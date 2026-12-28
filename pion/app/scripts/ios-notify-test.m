// The iOS notification service extension on a Mac (scripts/ios-product-test.sh, built with ASan and UBSan):
//   ios-notify-test VECTORS WORDS_DIR CORPUS
// holds what it says of a push to client/i18n/push-notice-vectors.json (the rule every end shares), to the web's own answer
// for a fixed-seed set of codes and to the ICU traps of a JavaScript rule (CORPUS: ios-notify-corpus.mjs), and what it
// does of the rest: the language it picks, the words it falls back on, the one time it hands the system the notification.
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <stdatomic.h>
#include <string.h>
#import "../ios/notify/notify_said.h"
#include "../native/push_lang.h"

static int failures;

#define CHECK(cond, ...)                                                    \
  do {                                                                      \
    if (!(cond)) {                                                          \
      failures++;                                                           \
      printf("FAIL %s:%d: %s\n    ", __FILE__, __LINE__, #cond);            \
      printf(__VA_ARGS__);                                                  \
      printf("\n");                                                         \
    }                                                                       \
  } while (0)

static id json_of(NSString *path) {
  NSData *data = [NSData dataWithContentsOfFile:path];
  if (!data) return nil;
  return [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
}

static BOOL same(NSString *got, id want) {
  if (want == nil || want == NSNull.null) return got == nil;
  return [got isEqualToString:want];
}

static NSString *show(NSString *s) { return s ? [NSString stringWithFormat:@"“%@”", s] : @"nil"; }

static NSMutableDictionary<NSString *, NSDictionary *> *words_of;
static NSString *words_dir;

static NSDictionary *words_for(NSString *lang) {
  NSDictionary *w = words_of[lang];
  if (!w) {
    w = sf_push_words_load(words_dir, lang);
    if (w) words_of[lang] = w;
  }
  return w;
}

// Each case of `cases` (name, kind, code, lang, origin, want) said as the extension says it, against its want.
static int run_cases(NSArray<NSDictionary *> *cases, NSString *what) {
  int bad = 0;
  for (NSDictionary *v in cases) {
    NSString *lang = sf_push_lang_of(v[@"lang"]);
    NSDictionary *words = words_for(lang);
    NSString *got = words ? sf_push_body(v[@"kind"], v[@"code"], words, lang, v[@"origin"]) : nil;
    if (!same(got, v[@"want"])) {
      bad++;
      if (bad <= 12) printf("%s %s: got %s, want %s\n    code %s\n", what.UTF8String, [v[@"name"] UTF8String], show(got).UTF8String, show(v[@"want"] == NSNull.null ? nil : v[@"want"]).UTF8String, [v[@"code"] UTF8String]);
    }
  }
  return bad;
}

// Every power of two a double has, and random doubles, as the web's String(d) writes them (CORPUS `numbers`: bits as hex).
static void web_numbers(NSArray<NSArray<NSString *> *> *rows) {
  int bad = 0;
  for (NSArray<NSString *> *row in rows) {
    uint64_t bits = strtoull(row[0].UTF8String, NULL, 16);
    double d;
    memcpy(&d, &bits, sizeof d);
    NSString *got = sf_js_number_string(d);
    if (![got isEqualToString:row[1]]) {
      bad++;
      if (bad <= 12) printf("number %s: got %s, want %s\n", row[0].UTF8String, got.UTF8String, row[1].UTF8String);
    }
  }
  CHECK(rows.count >= 2098 + 2900, "%lu numbers of the web's", (unsigned long)rows.count);
  CHECK(bad == 0, "%d of %lu numbers differ from the web's String(d) (the 2098 powers of two among them)", bad, (unsigned long)rows.count);
}

static void numbers(void) {
  struct { double value; const char *want; } rows[] = {
    {0, "0"}, {-0.0, "0"}, {1, "1"}, {-1.5, "-1.5"}, {123.456, "123.456"}, {100, "100"}, {1e20, "100000000000000000000"},
    {1e21, "1e+21"}, {1.5e21, "1.5e+21"}, {123456789012345680000.0, "123456789012345680000"}, {1e-6, "0.000001"}, {1e-7, "1e-7"},
    {1.5e-7, "1.5e-7"}, {0.1 + 0.2, "0.30000000000000004"}, {9007199254740992.0, "9007199254740992"}, {5e-324, "5e-324"},
    {1.7976931348623157e308, "1.7976931348623157e+308"}, {-1e21, "-1e+21"}, {0.5, "0.5"}, {12345.6789, "12345.6789"},
    {4.35, "4.35"}, {2.5e-5, "0.000025"}, {1e100, "1e+100"}, {123e-20, "1.23e-18"},
  };
  for (size_t i = 0; i < sizeof rows / sizeof rows[0]; i++) {
    NSString *got = sf_js_number_string(rows[i].value);
    CHECK([got isEqualToString:@(rows[i].want)], "%.17g said %s, want %s", rows[i].value, got.UTF8String, rows[i].want);
  }
}

static void languages(void) {
  struct { const char *group, *pushed, *device, *want; } rows[] = {
    // the person's choice wins over everything
    {"ja", "ko", "zh-Hant-TW", "ja"}, {"zh-TW", NULL, "en-US", "zh-TW"},
    // following the device's: its language now, not what was registered once
    {"system", "ko", "zh-Hant-TW", "zh-TW"}, {"system", NULL, "fr-FR", "en"}, {"system", "ja", "ja-JP", "ja"},
    // the app not opened since: what the cloud registered, then the device's
    {NULL, "ko", "en-US", "ko"}, {NULL, "zh-TW", "en-US", "zh-TW"}, {NULL, NULL, "fr-FR", "en"}, {"", "", "ja-JP", "ja"},
    // nothing at all
    {NULL, NULL, "", "zh"}, {NULL, NULL, NULL, "zh"},
  };
  for (size_t i = 0; i < sizeof rows / sizeof rows[0]; i++) {
    NSString *g = rows[i].group ? @(rows[i].group) : nil, *p = rows[i].pushed ? @(rows[i].pushed) : nil, *d = rows[i].device ? @(rows[i].device) : nil;
    NSString *got = sf_notify_lang(g, p, d);
    CHECK([got isEqualToString:@(rows[i].want)], "(%s, %s, %s) said %s, want %s", rows[i].group ?: "nil", rows[i].pushed ?: "nil", rows[i].device ?: "nil", got.UTF8String, rows[i].want);
  }
  struct { const char *locale, *want; } of[] = {
    {"zh-Hans-CN", "zh"}, {"zh-Hant", "zh-TW"}, {"zh_TW", "zh-TW"}, {"zh-HK", "zh-TW"}, {"zh-MO-x", "zh-TW"}, {"zh-CN", "zh"}, {"zh", "zh"}, {"ZH-hant-HK", "zh-TW"},
    {"ja-JP", "ja"}, {"ja_JP", "ja"}, {"jaX", "en"}, {"ko", "ko"}, {"ko-KR", "ko"}, {"kok", "en"}, {"fr", "en"}, {"  en-US ", "en"}, {"", "zh"}, {"  ", "zh"}, {"\xE2\x84\xAA" "o", "ko"},
  };
  for (size_t i = 0; i < sizeof of / sizeof of[0]; i++) {
    NSString *got = sf_push_lang_of(@(of[i].locale));
    CHECK([got isEqualToString:@(of[i].want)], "langOf(%s) said %s, want %s", of[i].locale, got.UTF8String, of[i].want);
  }
}

// A words directory of `words` (one JSON object), put as `lang`'s, in a new directory.
static NSString *scratch_words(NSString *lang, NSString *text) {
  NSString *dir = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID UUID].UUIDString];
  [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
  if (text) [text writeToFile:[dir stringByAppendingFormat:@"/%@.json", lang] atomically:NO encoding:NSUTF8StringEncoding error:nil];
  return dir;
}

static void fallbacks(void) {
  NSString *good = @"{\"cloud.notice.block\":\"B {text}\",\"cloud.notice.failed\":\"F {text}\",\"cloud.notice.plain.link\":\"[l]\",\"cloud.notice.plain.image\":\"[i]\",\"cloud.notice.plain.file\":\"[f]\",\"station.a.b\":\"x {why}\"}";
  NSString *code = @"{\"key\":\"station.a.b\",\"args\":{\"why\":\"y\"}}";
  NSDictionary *w = sf_push_words_load(scratch_words(@"en", good), @"en");
  CHECK(w != nil, "a small words file reads");
  CHECK([sf_push_body(@"failed", code, w, @"en", @"https://still.fail") isEqualToString:@"F x y"], "said from it: %s", show(sf_push_body(@"failed", code, w, @"en", @"https://still.fail")).UTF8String);
  CHECK([sf_push_body(@"block", code, w, @"en", @"https://still.fail") isEqualToString:@"B x y"], "block");
  // no file, a broken one, a missing wrapper, a blank wrapper, a wrapper that is not text, not an object, the wrong language
  NSArray<NSString *> *bad = @[
    @"{\"cloud.notice.block\":\"B {text}\",\"cloud.notice.failed\":\"F {text}\",\"cloud.notice.plain.link\":\"[l]\",\"cloud.notice.plain.image\":\"[i]\"}",
    @"{\"cloud.notice.block\":\"B {text}\",\"cloud.notice.failed\":\"F {text}\",\"cloud.notice.plain.link\":\"[l]\",\"cloud.notice.plain.image\":\"[i]\",\"cloud.notice.plain.file\":\" \\u00a0\\t\"}",
    @"{\"cloud.notice.block\":\"B {text}\",\"cloud.notice.failed\":7,\"cloud.notice.plain.link\":\"[l]\",\"cloud.notice.plain.image\":\"[i]\",\"cloud.notice.plain.file\":\"[f]\"}",
    @"{\"cloud.notice.block\":\"B {text}\"", @"[]", @"\"x\"", @"", @"null",
  ];
  for (NSString *text in bad) CHECK(sf_push_words_load(scratch_words(@"en", text), @"en") == nil, "a broken words file read: %s", text.UTF8String);
  CHECK(sf_push_words_load(scratch_words(@"en", nil), @"en") == nil, "no file");
  CHECK(sf_push_words_load(scratch_words(@"en", good), @"ja") == nil, "no file of that language");
  CHECK(sf_push_words_load(scratch_words(@"en", good), @"fr") == nil, "no such language");
  CHECK(sf_push_words_load(scratch_words(@"en", good), @"../en") == nil, "not a language");
  CHECK(sf_push_words_load(@"", @"en") == nil, "no directory");
  // the body: not a block or failure, not text, an incomplete catalog, a key the words lack
  CHECK(sf_push_body(@"message", code, w, @"en", @"") == nil, "message");
  CHECK(sf_push_body(@"done", code, w, @"en", @"") == nil, "done");
  CHECK(sf_push_body(@"failed", (id)@42, w, @"en", @"") == nil, "a code that is a number");
  CHECK(sf_push_body((id)NSNull.null, code, w, @"en", @"") == nil, "a kind that is null");
  CHECK(sf_push_body(@"failed", code, @{ @"station.a.b" : @"x {why}" }, @"en", @"") == nil, "no wrappers");
  CHECK(sf_push_body(@"failed", code, nil, @"en", @"") == nil, "no words");
  CHECK(sf_push_body(@"failed", @"{\"key\":\"station.a.c\",\"args\":{\"why\":\"y\"}}", w, @"en", @"") == nil, "a key the words lack");
  CHECK(sf_push_body(@"failed", @"", w, @"en", @"") == nil, "empty code");
  // a hostile code: nested far past any depth, or far past the size the cloud sends, is none (and runs down no stack)
  NSMutableString *deep = [NSMutableString string];
  for (int i = 0; i < 100000; i++) [deep appendString:@"{\"key\":\"station.a.b\",\"args\":{\"why\":"];
  CHECK(sf_push_body(@"failed", deep, w, @"en", @"") == nil, "100000 levels deep");
  NSMutableString *arrays = [NSMutableString string];
  for (int i = 0; i < 100000; i++) [arrays appendString:@"["];
  CHECK(sf_push_body(@"failed", arrays, w, @"en", @"") == nil, "100000 arrays deep");
  NSString *big = [NSString stringWithFormat:@"{\"key\":\"station.a.b\",\"args\":{\"why\":\"%@\"}}", [@"" stringByPaddingToLength:20000 withString:@"x" startingAtIndex:0]];
  CHECK(sf_push_body(@"failed", big, w, @"en", @"") == nil, "20000 characters of code");
  CHECK(sf_push_words_load(scratch_words(@"en", [@"{\"pad\":\"" stringByAppendingString:[[@"" stringByPaddingToLength:1100000 withString:@"x" startingAtIndex:0] stringByAppendingString:@"\"}"]]), @"en") == nil, "a words file over a megabyte");
  CHECK(sf_push_body(@"failed", @"{\"key\":\"station.a.b\",\"args\":{\"why\":\"   \"}}", @{ @"cloud.notice.block" : @"B", @"cloud.notice.failed" : @"{text}", @"cloud.notice.plain.link" : @"l", @"cloud.notice.plain.image" : @"i", @"cloud.notice.plain.file" : @"f", @"station.a.b" : @"{why}" }, @"en", @"") == nil, "nothing left to say");
}

// A words file the catalog would never write (an entry that is no words, a wrapper that says nothing of the text, no list
// separator): the cloud's text stays, and never the key of a word that is missing.
static void broken_words(void) {
  NSDictionary *good = @{ @"cloud.notice.block" : @"B {text}", @"cloud.notice.failed" : @"F {text}", @"cloud.notice.plain.link" : @"[l]", @"cloud.notice.plain.image" : @"[i]",
                          @"cloud.notice.plain.file" : @"[f]", @"station.a.b" : @"x {why}", @"station.a.l" : @"list {xs}", @"station.list.separator" : @", ",
                          @"station.a.p" : @{ @"one" : @"{n} item", @"other" : @"{n} items" } };
  NSString *code = @"{\"key\":\"station.a.b\",\"args\":{\"why\":\"y\"}}";
  NSString *list = @"{\"key\":\"station.a.l\",\"args\":{\"xs\":{\"list\":[\"p\",\"q\"]}}}";
  NSString *plural = @"{\"key\":\"station.a.p\",\"args\":{\"n\":1}}";
  CHECK([sf_push_body(@"failed", code, good, @"en", @"") isEqualToString:@"F x y"], "good words say it");
  CHECK([sf_push_body(@"failed", list, good, @"en", @"") isEqualToString:@"F list p, q"], "a list says it: %s", show(sf_push_body(@"failed", list, good, @"en", @"")).UTF8String);
  CHECK([sf_push_body(@"failed", plural, good, @"en", @"") isEqualToString:@"F 1 item"], "a plural says it");
  void (^with)(NSString *, id, NSString *, NSString *) = ^(NSString *key, id value, NSString *use, NSString *what) {
    NSMutableDictionary *w = [good mutableCopy];
    if (value) w[key] = value; else [w removeObjectForKey:key];
    CHECK(sf_push_body(@"failed", use, w, @"en", @"") == nil, "%s: the cloud's text stays, got %s", what.UTF8String, show(sf_push_body(@"failed", use, w, @"en", @"")).UTF8String);
  };
  with(@"station.a.b", @42, code, @"an entry that is a number");
  with(@"station.a.b", @{}, code, @"an entry that is an empty object");
  with(@"station.a.b", NSNull.null, code, @"an entry that is null");
  with(@"station.a.b", @[ @"x {why}" ], code, @"an entry that is a list");
  with(@"station.a.b", @" \t\u00a0", code, @"a blank entry");
  with(@"station.a.b", @{ @"other" : @7 }, code, @"a plural whose other is a number");
  with(@"station.a.b", @{ @"one" : @"x {why}" }, code, @"a plural with no other");
  with(@"station.a.p", @{ @"one" : @3, @"other" : @"{n} items" }, plural, @"a plural whose one is a number");
  with(@"station.a.p", @{ @"one" : @"{n} item", @"other" : @" " }, @"{\"key\":\"station.a.p\",\"args\":{\"n\":2}}", @"a plural whose other is blank (said of 2)");
  with(@"station.list.separator", nil, list, @"no list separator");
  with(@"station.list.separator", @"", list, @"a blank list separator");
  with(@"station.list.separator", @7, list, @"a list separator that is a number");
  with(@"cloud.notice.failed", @"F", code, @"a failure's words without {text}");
  with(@"cloud.notice.failed", @{ @"other" : @"F {text}" }, code, @"a failure's words that are a plural");
  NSMutableDictionary *noblock = [good mutableCopy];
  noblock[@"cloud.notice.block"] = @"B";
  CHECK(sf_push_body(@"block", code, noblock, @"en", @"") == nil, "a block's words without {text}");
  NSString *dir = scratch_words(@"en", @"{\"cloud.notice.block\":\"B\",\"cloud.notice.failed\":\"F {text}\",\"cloud.notice.plain.link\":\"[l]\",\"cloud.notice.plain.image\":\"[i]\",\"cloud.notice.plain.file\":\"[f]\"}");
  CHECK(sf_push_words_load(dir, @"en") == nil, "a words file whose block lacks {text} is not read");
}

// The app group's file (SF_PUSH_LANG_FILE): read small, whole, as text under its names; nothing else is taken.
static void lang_file(void) {
  NSString *dir = scratch_words(@"x", nil);
  NSURL *url = [NSURL fileURLWithPath:dir isDirectory:YES];
  void (^put)(NSString *) = ^(NSString *text) { [text writeToFile:[dir stringByAppendingPathComponent:SF_PUSH_LANG_FILE] atomically:YES encoding:NSUTF8StringEncoding error:nil]; };
  CHECK(sf_notify_lang_file_value(url, SF_PUSH_LANGUAGE_KEY) == nil, "no file");
  CHECK(sf_notify_lang_file_value(nil, SF_PUSH_LANGUAGE_KEY) == nil, "no directory");
  put(@"{\"language\":\"ja\",\"lang\":\"zh-TW\"}");
  CHECK([sf_notify_lang_file_value(url, SF_PUSH_LANGUAGE_KEY) isEqualToString:@"ja"], "the choice");
  CHECK([sf_notify_lang_file_value(url, SF_PUSH_LANG_KEY) isEqualToString:@"zh-TW"], "the language shown");
  put(@"{\"language\":\"system\"}");
  CHECK([sf_notify_lang_file_value(url, SF_PUSH_LANGUAGE_KEY) isEqualToString:@"system"] && sf_notify_lang_file_value(url, SF_PUSH_LANG_KEY) == nil, "the sentinel, and no lang");
  for (NSString *bad in @[ @"{", @"[\"ja\"]", @"\"ja\"", @"{\"language\":7}", @"{\"language\":null}", @"", @"{\"language\":\"ja\"} x" ]) {
    put(bad);
    CHECK(sf_notify_lang_file_value(url, SF_PUSH_LANGUAGE_KEY) == nil, "a file that is not the language's: %s", bad.UTF8String);
  }
  // past the size the app writes: not read (a file of a thousand and a few bytes that is JSON all the same)
  put([NSString stringWithFormat:@"{\"language\":\"ja\",\"pad\":\"%@\"}", [@"" stringByPaddingToLength:SF_PUSH_LANG_FILE_MAX withString:@"x" startingAtIndex:0]]);
  CHECK(sf_notify_lang_file_value(url, SF_PUSH_LANGUAGE_KEY) == nil, "a file past %d bytes", SF_PUSH_LANG_FILE_MAX);
  put([NSString stringWithFormat:@"{\"language\":\"ja\",\"pad\":\"%@\"}", [@"" stringByPaddingToLength:SF_PUSH_LANG_FILE_MAX - 40 withString:@"x" startingAtIndex:0]]);
  CHECK([sf_notify_lang_file_value(url, SF_PUSH_LANGUAGE_KEY) isEqualToString:@"ja"], "a file just within it");
  put(@"{\"language\":\"ja\"}");
  [NSFileManager.defaultManager removeItemAtPath:[dir stringByAppendingPathComponent:SF_PUSH_LANG_FILE] error:nil];
  [NSFileManager.defaultManager createDirectoryAtPath:[dir stringByAppendingPathComponent:SF_PUSH_LANG_FILE] withIntermediateDirectories:NO attributes:nil error:nil];
  CHECK(sf_notify_lang_file_value(url, SF_PUSH_LANGUAGE_KEY) == nil, "a directory where the file should be");
}

// A text of link openings with no end must be read once, not at every start (the rule's regular expressions give back nothing
// they took, or the time of a push would be spent on it): 2000 characters, well within the 140-character cut of what is said.
static void slow_text(void) {
  NSDictionary *w = @{ @"cloud.notice.block" : @"B {text}", @"cloud.notice.failed" : @"F {text}", @"cloud.notice.plain.link" : @"[l]", @"cloud.notice.plain.image" : @"[i]",
                       @"cloud.notice.plain.file" : @"[f]", @"station.a.b" : @"x {why}" };
  for (NSString *piece in @[ @"[a](", @"![a](", @"[a](<", @"[a]( \t", @"[a](x \n" ]) {
    NSString *why = [@"" stringByPaddingToLength:2000 withString:piece startingAtIndex:0];
    NSData *json = [NSJSONSerialization dataWithJSONObject:@{ @"key" : @"station.a.b", @"args" : @{ @"why" : why } } options:0 error:nil];
    NSString *code = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    CFAbsoluteTime began = CFAbsoluteTimeGetCurrent();
    NSString *got = sf_push_body(@"block", code, w, @"en", @"");
    double ms = (CFAbsoluteTimeGetCurrent() - began) * 1000;
    CHECK(got != nil && ms < 200, "2000 characters of %s took %.0f ms", piece.UTF8String, ms);
  }
}

// What the extension hands the system for `userInfo`, and how many times; the system's time running out where `late`.
typedef struct { int times; NSString *body; NSString *title; NSString *thread; BOOL late; } Delivery;

static Delivery deliver(NSDictionary *userInfo, BOOL expire_first) {
  __block Delivery out = { 0, nil, nil, nil, NO };
  UNMutableNotificationContent *content = [UNMutableNotificationContent new];
  content.title = @"部署挂了";
  content.body = @"出错 · from the cloud";
  content.threadIdentifier = @"w/s/c";
  content.userInfo = userInfo;
  UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:@"n" content:content trigger:nil];
  UNNotificationServiceExtension *service = [NSClassFromString(@"SFNotifyService") new];
  __block dispatch_block_t held = nil;
  if (expire_first) sf_notify_render_hook = ^(dispatch_block_t render) { held = [render copy]; };
  [service didReceiveNotificationRequest:request withContentHandler:^(UNNotificationContent *c) {
    out.times++;
    out.body = out.times == 1 ? c.body : out.body;
    out.title = out.times == 1 ? c.title : out.title;
    out.thread = out.times == 1 ? c.threadIdentifier : out.thread;
  }];
  if (expire_first) {
    [service serviceExtensionTimeWillExpire];
    out.late = held != nil;
    if (held) held();
    // (and again, the system calling twice)
    [service serviceExtensionTimeWillExpire];
    sf_notify_render_hook = nil;
  }
  return out;
}

static void service(NSArray<NSDictionary *> *vectors, NSString *words) {
  NSDictionary *known = nil;
  for (NSDictionary *v in vectors) {
    if ([v[@"name"] isEqualToString:@"failedWhy with plain text ja"]) known = v;
  }
  CHECK(known != nil, "the vector the service is shown with");
  NSString *code = known[@"code"], *want = known[@"want"];
  sf_notify_words_hook = ^NSString *(void) { return words; };
  sf_notify_origin_hook = ^NSString *(void) { return known[@"origin"]; };
  sf_notify_device_hook = ^NSString *(void) { return @"zh-Hant-TW"; };
  __block NSString *group = @"ja";
  sf_notify_group_hook = ^NSString *(NSString *key) { return [key isEqualToString:SF_PUSH_LANGUAGE_KEY] ? group : nil; };
  NSDictionary *info = @{ @"kind" : known[@"kind"], @"noticeCode" : code, @"lang" : @"en", @"tag" : @"w/s/c" };
  Delivery d = deliver(info, NO);
  CHECK(d.times == 1, "handed over %d times", d.times);
  CHECK([d.body isEqualToString:want], "the body %s, want %s", show(d.body).UTF8String, show(want).UTF8String);
  CHECK([d.title isEqualToString:@"部署挂了"] && [d.thread isEqualToString:@"w/s/c"], "only the body changes: %s / %s", show(d.title).UTF8String, show(d.thread).UTF8String);
  // the person following the device's language says it in that one
  group = @"system";
  d = deliver(info, NO);
  NSString *tw = sf_push_body(known[@"kind"], code, words_for(@"zh-TW"), @"zh-TW", known[@"origin"]);
  CHECK(tw != nil && [d.body isEqualToString:tw], "following the device (zh-Hant-TW): %s, want %s", show(d.body).UTF8String, show(tw).UTF8String);
  // the app not opened since: the cloud's registered language
  group = nil;
  d = deliver(info, NO);
  NSString *en = sf_push_body(known[@"kind"], code, words_for(@"en"), @"en", known[@"origin"]);
  CHECK(en != nil && [d.body isEqualToString:en], "from the push's lang: %s, want %s", show(d.body).UTF8String, show(en).UTF8String);
  // the app group's file, read as the extension reads it (the person's choice in it, none of the push's)
  NSString *gdir = scratch_words(@"x", nil);
  [@"{\"language\":\"ko\",\"lang\":\"ko\"}" writeToFile:[gdir stringByAppendingPathComponent:SF_PUSH_LANG_FILE] atomically:YES encoding:NSUTF8StringEncoding error:nil];
  sf_notify_group_hook = nil;
  sf_notify_group_dir_hook = ^NSURL *(void) { return [NSURL fileURLWithPath:gdir isDirectory:YES]; };
  d = deliver(info, NO);
  NSString *ko = sf_push_body(known[@"kind"], code, words_for(@"ko"), @"ko", known[@"origin"]);
  CHECK(ko != nil && [d.body isEqualToString:ko], "from the app group's file: %s, want %s", show(d.body).UTF8String, show(ko).UTF8String);
  sf_notify_group_dir_hook = ^NSURL *(void) { return nil; };
  d = deliver(info, NO);
  CHECK([d.body isEqualToString:en], "no group: the push's lang: %s", show(d.body).UTF8String);
  sf_notify_group_dir_hook = nil;
  sf_notify_group_hook = ^NSString *(NSString *key) { return [key isEqualToString:SF_PUSH_LANGUAGE_KEY] ? group : nil; };
  // nothing to say, nothing changed: not a block or failure, a code that is no text, none, a bad code, words that are not there
  group = @"ja";
  NSArray<NSDictionary *> *as_is = @[
    @{ @"kind" : @"message", @"noticeCode" : code },
    @{ @"kind" : @"done", @"noticeCode" : code },
    @{ @"kind" : @"failed", @"noticeCode" : @42 },
    @{ @"kind" : @"failed", @"noticeCode" : @"" },
    @{ @"kind" : @"failed" },
    @{ @"kind" : @7, @"noticeCode" : code },
    @{ @"kind" : @"failed", @"noticeCode" : @"{not json" },
    @{ @"kind" : @"failed", @"noticeCode" : @"{\"key\":\"station.no.such\"}" },
    @{},
  ];
  for (NSDictionary *u in as_is) {
    d = deliver(u, NO);
    CHECK(d.times == 1 && [d.body isEqualToString:@"出错 · from the cloud"], "left as it came: %s (%s)", u.description.UTF8String, show(d.body).UTF8String);
  }
  sf_notify_words_hook = ^NSString *(void) { return @"/nonexistent/words"; };
  d = deliver(info, NO);
  CHECK(d.times == 1 && [d.body isEqualToString:@"出错 · from the cloud"], "no words: the cloud's text (%s)", show(d.body).UTF8String);
  // the system's time runs out before the rendering ends: what came, handed over once, never the words after
  sf_notify_words_hook = ^NSString *(void) { return words; };
  d = deliver(info, YES);
  CHECK(d.late, "the rendering was held back");
  CHECK(d.times == 1, "handed over %d times when the time ran out", d.times);
  CHECK([d.body isEqualToString:@"出错 · from the cloud"], "as it came: %s", show(d.body).UTF8String);
  sf_notify_group_hook = nil;
  sf_notify_device_hook = nil;
  sf_notify_words_hook = nil;
  sf_notify_origin_hook = nil;
}

// The system calls `didReceiveNotificationRequest:` and `serviceExtensionTimeWillExpire` from threads of its own: run
// together, each push is handed over once, whichever comes first (run under ThreadSanitizer: no data race).
static void stress(NSArray<NSDictionary *> *vectors, NSString *words) {
  NSDictionary *known = nil;
  for (NSDictionary *v in vectors) {
    if ([v[@"name"] isEqualToString:@"failedWhy with plain text ja"]) known = v;
  }
  sf_notify_words_hook = ^NSString *(void) { return words; };
  sf_notify_origin_hook = ^NSString *(void) { return known[@"origin"]; };
  sf_notify_device_hook = ^NSString *(void) { return @"ja"; };
  sf_notify_group_hook = ^NSString *(NSString *key) { (void)key; return nil; };
  NSDictionary *info = @{ @"kind" : known[@"kind"], @"noticeCode" : known[@"code"], @"lang" : @"en" };
  UNMutableNotificationContent *content = [UNMutableNotificationContent new];
  content.title = @"t";
  content.body = @"as it came";
  content.userInfo = info;
  UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:@"n" content:content trigger:nil];
  dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
  __block _Atomic int handed = 0, rendered = 0;
  const int rounds = 400;
  for (int i = 0; i < rounds; i++) {
    __block _Atomic int times = 0;
    UNNotificationServiceExtension *service = [NSClassFromString(@"SFNotifyService") new];
    dispatch_group_t group = dispatch_group_create();
    dispatch_semaphore_t go = dispatch_semaphore_create(0);
    dispatch_group_async(group, queue, ^{
      dispatch_semaphore_wait(go, DISPATCH_TIME_FOREVER);
      [service didReceiveNotificationRequest:request withContentHandler:^(UNNotificationContent *c) {
        atomic_fetch_add(&times, 1);
        if (![c.body isEqualToString:@"as it came"]) atomic_fetch_add(&rendered, 1);
      }];
    });
    dispatch_group_async(group, queue, ^{
      dispatch_semaphore_wait(go, DISPATCH_TIME_FOREVER);
      for (int k = 0; k < 3; k++) [service serviceExtensionTimeWillExpire];
    });
    dispatch_semaphore_signal(go);
    dispatch_semaphore_signal(go);
    dispatch_group_wait(group, DISPATCH_TIME_FOREVER);
    // (the push renders as it is received, so it has handed over by now: the expiry before it, or after, changes nothing)
    [service serviceExtensionTimeWillExpire];
    if (atomic_load(&times) != 1) atomic_fetch_add(&handed, 1);
    CHECK(atomic_load(&times) == 1, "round %d handed over %d times", i, atomic_load(&times));
  }
  CHECK(atomic_load(&handed) == 0, "%d rounds did not hand over exactly once", atomic_load(&handed));
  sf_notify_group_hook = nil;
  sf_notify_device_hook = nil;
  sf_notify_words_hook = nil;
  sf_notify_origin_hook = nil;
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc != 4) return 2;
    words_dir = @(argv[2]);
    words_of = [NSMutableDictionary new];
    for (NSString *lang in @[ @"zh", @"zh-TW", @"en", @"ja", @"ko" ]) CHECK(words_for(lang) != nil, "words of %s", lang.UTF8String);

    NSArray<NSDictionary *> *vectors = [json_of(@(argv[1])) objectForKey:@"vectors"];
    CHECK(vectors.count >= 81, "%lu shared vectors (the first 81 were held when this test was written)", (unsigned long)vectors.count);
    NSMutableArray<NSDictionary *> *want = [NSMutableArray new];
    for (NSDictionary *v in vectors) {
      NSMutableDictionary *m = [v mutableCopy];
      m[@"want"] = v[@"want"] ?: NSNull.null;
      [want addObject:m];
    }
    int bad = run_cases(want, @"vector");
    CHECK(bad == 0, "%d of %lu shared vectors differ", bad, (unsigned long)vectors.count);

    NSDictionary *corpus = json_of(@(argv[3]));
    NSArray<NSDictionary *> *cases = corpus[@"cases"];
    CHECK([corpus[@"n"] intValue] == 2000 && cases.count == 2000, "%lu corpus cases", (unsigned long)cases.count);
    int diff = run_cases(cases, @"corpus");
    CHECK(diff == 0, "%d of %lu corpus cases differ from the web's answer", diff, (unsigned long)cases.count);

    web_numbers(corpus[@"numbers"]);
    numbers();
    languages();
    broken_words();
    lang_file();
    slow_text();
    fallbacks();
    service(vectors, words_dir);
    stress(vectors, words_dir);

    if (failures) {
      printf("iOS notification extension: %d failed\n", failures);
      return 1;
    }
    printf("iOS notification extension: %lu vectors, %lu corpus cases, passed\n", (unsigned long)vectors.count, (unsigned long)cases.count);
  }
  return 0;
}
