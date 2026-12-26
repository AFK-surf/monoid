// What the notification service extension says of a push: web/src/push-notice.ts, shared/plain.ts and
// client/i18n/brand.ts read again in Foundation, held to client/i18n/push-notice-vectors.json and to the web's own
// answer for a few thousand codes (pion/app/scripts/ios-notify-test.m). The web is the rule where it and the client core
// part (a no-break space, U+0085 and U+FEFF are no alike to both).
//
// A JavaScript regular expression is not an ICU one, so each is written again here:
//   - \s is JavaScript's white space (JSWS below), \w is ASCII, `$` is the text's end (\z), a flag-less `.` leaves out the
//     four line terminators JavaScript knows;
//   - /i is spelled out in the letters it names (ICU folds ſ to s and the Kelvin sign to k; JavaScript, without /u, does
//     not), /m's `^` is the text's start or after one of those four;
//   - a replacement is made by hand from the matches (never an ICU template), and a regex without /g changes its first
//     match alone.
#import "notify_said.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

// ---- JavaScript's white space and numbers ----

static BOOL sf_js_space(unichar c) {
  switch (c) {
    case 0x09: case 0x0A: case 0x0B: case 0x0C: case 0x0D: case 0x20: case 0xA0: case 0x1680:
    case 0x2028: case 0x2029: case 0x202F: case 0x205F: case 0x3000: case 0xFEFF:
      return YES;
    default:
      return c >= 0x2000 && c <= 0x200A;
  }
}

// JavaScript's strings are UTF-16 units and its split, replace, indexOf, startsWith and endsWith compare them as they are.
// Foundation's defaults fold a letter and its combining mark into one character, so each is told to be literal.
static NSArray<NSString *> *sf_split_literal(NSString *s, NSString *sep) {
  NSMutableArray<NSString *> *parts = [NSMutableArray new];
  NSUInteger at = 0;
  for (;;) {
    NSRange r = [s rangeOfString:sep options:NSLiteralSearch range:NSMakeRange(at, s.length - at)];
    if (r.location == NSNotFound) break;
    [parts addObject:[s substringWithRange:NSMakeRange(at, r.location - at)]];
    at = NSMaxRange(r);
  }
  [parts addObject:[s substringFromIndex:at]];
  return parts;
}

static NSString *sf_replace_literal(NSString *s, NSString *from, NSString *to) {
  return [s stringByReplacingOccurrencesOfString:from withString:to options:NSLiteralSearch range:NSMakeRange(0, s.length)];
}

static BOOL sf_has_prefix(NSString *s, NSString *p) {
  return s.length >= p.length && [[s substringToIndex:p.length] isEqualToString:p];
}

static BOOL sf_has_suffix(NSString *s, NSString *p) {
  return s.length >= p.length && [[s substringFromIndex:s.length - p.length] isEqualToString:p];
}

static NSString *sf_trim_end(NSString *s) {
  NSUInteger n = s.length;
  while (n > 0 && sf_js_space([s characterAtIndex:n - 1])) n--;
  return n == s.length ? s : [s substringToIndex:n];
}

static NSString *sf_trim(NSString *s) {
  s = sf_trim_end(s);
  NSUInteger i = 0;
  while (i < s.length && sf_js_space([s characterAtIndex:i])) i++;
  return i == 0 ? s : [s substringFromIndex:i];
}

// Number::toString (ECMAScript 7.1.12.1): the fewest digits that read back as the same double, then written by where
// the point falls.
NSString *sf_js_number_string(double value) {
  if (value == 0) return @"0";
  if (!isfinite(value)) return isnan(value) ? @"NaN" : value < 0 ? @"-Infinity" : @"Infinity";
  BOOL negative = value < 0;
  double a = fabs(value);
  // The shortest digits that read back as `a`. The nearest decimal of p digits is the one to try first; where it does not
  // read back (below a power of two the doubles lie closer on the lower side), its neighbour in the last digit may.
  char digits[32];
  int k = 0, e = 0;
  for (int p = 1; p <= 17; p++) {
    char buf[48];
    snprintf(buf, sizeof buf, "%.*e", p - 1, a);
    unsigned long long near = 0;
    const char *c = buf;
    for (; *c && *c != 'e'; c++) {
      if (*c != '.') near = near * 10 + (unsigned long long)(*c - '0');
    }
    int x = *c ? atoi(c + 1) : 0;
    BOOL found = NO;
    for (int step = 0; step < 3 && !found; step++) {
      unsigned long long cand = step == 0 ? near : step == 1 ? near + 1 : near - 1;
      if (step == 2 && near == 0) break;
      char text[48];
      snprintf(text, sizeof text, "%lluE%d", cand, x - (p - 1));
      if (p < 17 && strtod(text, NULL) != a) continue;
      k = snprintf(digits, sizeof digits, "%llu", cand);
      e = x + k - p;
      found = YES;
    }
    if (found) break;
  }
  while (k > 1 && digits[k - 1] == '0') k--;
  digits[k] = 0;
  int n = e + 1;
  NSMutableString *out = [NSMutableString stringWithString:negative ? @"-" : @""];
  NSString *ds = [NSString stringWithUTF8String:digits];
  if (k <= n && n <= 21) {
    [out appendString:ds];
    for (int i = 0; i < n - k; i++) [out appendString:@"0"];
  } else if (0 < n && n <= 21) {
    [out appendFormat:@"%@.%@", [ds substringToIndex:n], [ds substringFromIndex:n]];
  } else if (-6 < n && n <= 0) {
    [out appendString:@"0."];
    for (int i = 0; i < -n; i++) [out appendString:@"0"];
    [out appendString:ds];
  } else {
    int x = n - 1;
    [out appendString:[ds substringToIndex:1]];
    if (k > 1) [out appendFormat:@".%@", [ds substringFromIndex:1]];
    [out appendFormat:@"e%c%d", x < 0 ? '-' : '+', abs(x)];
  }
  return out;
}

// ---- the regular expressions ----

// JavaScript's \s, as the inside of an ICU set.
#define JSWS @"\\t\\n\\x{0B}\\f\\r\\x{20}\\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}"
#define WSP @"[" JSWS @"]"
#define NWS @"[^" JSWS @"]"
// (what /i names, by its letters: https?: | mailto:, and www.)
#define HTTP @"[Hh][Tt][Tt][Pp][Ss]?"
#define MAILTO @"[Mm][Aa][Ii][Ll][Tt][Oo]"
#define WWW @"[Ww][Ww][Ww]\\."
// (a flag-less JavaScript `.`)
#define DOT @"[^\\n\\r\\x{2028}\\x{2029}]"

static NSRegularExpression *rx_names, *rx_fill, *rx_key, *rx_spaces, *rx_grapheme;
static NSRegularExpression *rx_fence, *rx_rule, *rx_heading, *rx_bullet, *rx_row, *rx_hrule;
static NSRegularExpression *rx_held;
static NSRegularExpression *rx_image_link, *rx_link, *rx_image_cut, *rx_link_cut, *rx_angle_label, *rx_angle, *rx_angle_label_cut, *rx_angle_cut;
static NSRegularExpression *rx_channel, *rx_user, *rx_here, *rx_url, *rx_strong, *rx_em, *rx_escape;
static NSRegularExpression *rx_scheme_start, *rx_scheme_net, *rx_image_name, *rx_still_name, *rx_still_command;
static BOOL sf_rules_ok;

static NSRegularExpression *rx(NSString *pattern) {
  NSError *error = nil;
  NSRegularExpression *re = [NSRegularExpression regularExpressionWithPattern:pattern options:0 error:&error];
  if (!re) {
    NSLog(@"notify: regular expression %@: %@", pattern, error);
    sf_rules_ok = NO;
  }
  return re;
}

static void sf_rules(void) {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    sf_rules_ok = YES;
    rx_names = rx(@"\\{([A-Za-z0-9_]+)\\}");
    rx_fill = rx(@"\\{([A-Za-z0-9_]+)\\}");
    rx_key = rx(@"\\Astation\\.[A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)+\\z");
    rx_spaces = rx(WSP @"+");
    rx_grapheme = rx(@"\\X");
    // plainText's lines
    rx_fence = rx(@"\\A {0,3}(?:```|~~~)");
    rx_rule = rx(@"\\A" WSP @"*\\|?" WSP @"*:?-{3,}:?" WSP @"*(?:\\|" WSP @"*:?-{3,}:?" WSP @"*)*\\|?" WSP @"*\\z");
    rx_heading = rx(@"\\A {0,3}(?:#{1,6}" WSP @"+|>" WSP @"?)+");
    rx_bullet = rx(@"\\A" WSP @"*(?:[-*+•]|[0-9]+[.)])" WSP @"+(?:\\[[ xX]\\]" WSP @"+)?");
    rx_row = rx(@"\\A" WSP @"*\\|(" DOT @"*?)\\|?" WSP @"*\\z");
    rx_hrule = rx(@"\\A {0,3}(?:[-*_]" WSP @"*){3,}\\z");
    // (a code span, or a letter of the private use area already there)
    rx_held = rx(@"(`+)([^`]*?)\\1|[\\x{E000}-\\x{F8FF}]");
    // plainText's marks
    // (possessive where what follows cannot give back what was taken: a text with no closing parenthesis is then read once)
    rx_image_link = rx(@"!\\[[^\\]\\n]*+\\]\\(" WSP @"*+<?+([^)" JSWS @">]*+)>?+[^)]*+\\)");
    rx_link = rx(@"\\[([^\\]\\n]*+)\\]\\(" WSP @"*+<?+([^)" JSWS @">]*+)>?+[^)]*+\\)");
    rx_image_cut = rx(@"!\\[[^\\]\\n]*\\]\\(" WSP @"*<?((?:" HTTP @":|" MAILTO @":|" WWW @")" @"[^)" JSWS @">]*)[^)\\n]*\\z");
    rx_link_cut = rx(@"\\[([^\\]\\n]*)\\]\\(" WSP @"*<?((?:" HTTP @":|" MAILTO @":|" WWW @")" @"[^)" JSWS @">]*)[^)\\n]*\\z");
    rx_angle_label = rx(@"<((?:https?|mailto):[^>|" JSWS @"]+)\\|([^>]+)>");
    rx_angle = rx(@"<((?:https?|mailto):[^>|" JSWS @"]+)>");
    rx_angle_label_cut = rx(@"<(?:" HTTP @"|" MAILTO @"):[^>|" JSWS @"]+\\|([^>\\n]+)\\z");
    rx_angle_cut = rx(@"<(?:" HTTP @"|" MAILTO @"):[^>|" JSWS @"]+\\|?\\z");
    rx_channel = rx(@"<#[A-Z0-9]+\\|([^>]+)>");
    rx_user = rx(@"<@[A-Z0-9]+\\|([^>]+)>");
    rx_here = rx(@"<!(here|channel|everyone)(?:\\|[^>]*)?>");
    rx_url = rx(@"https?://[^" JSWS @"<>()\\x{E000}-\\x{F8FF}]+");
    rx_strong = rx(@"(\\*\\*|__|~~)(?=" NWS @")([^\\n]*?" NWS @")\\1");
    // (/m's ^: the text's start, or after \n, \r, U+2028 or U+2029)
    rx_em = rx(@"((?:\\A|(?<=[\\n\\r\\x{2028}\\x{2029}]))|[^A-Za-z0-9_*])([*_])(?=[^" JSWS @"*_])([^\\n]*?[^" JSWS @"*_])\\2(?![A-Za-z0-9_*])");
    rx_escape = rx(@"\\\\([\\\\`*_{}\\[\\]()#+\\-.!|~>])");
    rx_scheme_start = rx(@"\\A(?:" HTTP @":|" MAILTO @":|" WWW @")");
    rx_scheme_net = rx(@"\\A(?:" HTTP @"|" MAILTO @"):");
    rx_image_name = rx(@"\\.(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Gg][Ii][Ff]|[Ww][Ee][Bb][Pp]|[Ss][Vv][Gg]|[Hh][Ee][Ii][Cc]|[Aa][Vv][Ii][Ff])(?:\\?[^)" JSWS @"]*)?\\z");
    // brand.ts
    rx_still_name = rx(@"(?<![A-Za-z0-9_./@-])still\\.fail(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_])");
    rx_still_command = rx(@"(?<=~[/\\\\]\\.)stillfail(?![A-Za-z0-9_.-])|(?<![A-Za-z0-9_./@\\\\~-])stillfail(?![A-Za-z0-9_./@\\\\]|-(?!station))");
  });
}

typedef NSString *(^SFSub)(NSTextCheckingResult *m);

static NSString *sf_group(NSTextCheckingResult *m, NSString *s, NSUInteger i) {
  NSRange r = [m rangeAtIndex:i];
  return r.location == NSNotFound ? nil : [s substringWithRange:r];
}

// String.prototype.replace: each match (the first alone, without /g) said by `say`, the rest as it is.
static NSString *sf_replace(NSRegularExpression *re, NSString *s, BOOL all, SFSub say) {
  NSRange whole = NSMakeRange(0, s.length);
  NSArray<NSTextCheckingResult *> *found;
  if (all) {
    found = [re matchesInString:s options:0 range:whole];
  } else {
    NSTextCheckingResult *first = [re firstMatchInString:s options:0 range:whole];
    found = first ? @[ first ] : @[];
  }
  if (found.count == 0) return s;
  NSMutableString *out = [NSMutableString stringWithCapacity:s.length];
  NSUInteger at = 0;
  for (NSTextCheckingResult *m in found) {
    [out appendString:[s substringWithRange:NSMakeRange(at, m.range.location - at)]];
    [out appendString:say(m)];
    at = NSMaxRange(m.range);
  }
  [out appendString:[s substringFromIndex:at]];
  return out;
}

static BOOL sf_test(NSRegularExpression *re, NSString *s) {
  return [re firstMatchInString:s options:0 range:NSMakeRange(0, s.length)] != nil;
}

// ---- shared/plain.ts ----

static NSString *sf_target(NSString *url, NSString *link, NSString *image, NSString *file) {
  if (sf_test(rx_scheme_start, url)) return link;
  return sf_test(rx_image_name, url) ? image : file;
}

static NSString *sf_picture(NSString *url, NSString *image, NSString *file) {
  return sf_test(rx_scheme_net, url) || sf_test(rx_image_name, url) ? image : file;
}

// plainText's `marks`: each regex asked of the text the pass before made.
static NSString *sf_marks_of(NSString *text, NSString *link, NSString *image, NSString *file) {
  __block NSString *cur = text;
  NSString * (^pass)(NSRegularExpression *, BOOL, NSString * (^)(NSTextCheckingResult *, NSString *)) =
      ^NSString *(NSRegularExpression *re, BOOL all, NSString * (^say)(NSTextCheckingResult *, NSString *)) {
        NSString *in = cur;
        cur = sf_replace(re, in, all, ^NSString *(NSTextCheckingResult *m) { return say(m, in); });
        return cur;
      };
  NSString * (^label_or_target)(NSTextCheckingResult *, NSString *) = ^NSString *(NSTextCheckingResult *m, NSString *in) {
    NSString *label = sf_group(m, in, 1) ?: @"";
    return sf_trim(label).length != 0 ? label : sf_target(sf_group(m, in, 2) ?: @"", link, image, file);
  };
  NSString * (^picture)(NSTextCheckingResult *, NSString *) = ^NSString *(NSTextCheckingResult *m, NSString *in) {
    return sf_picture(sf_group(m, in, 1) ?: @"", image, file);
  };
  NSString * (^to_link)(NSTextCheckingResult *, NSString *) = ^NSString *(NSTextCheckingResult *m, NSString *in) {
    (void)m; (void)in;
    return link;
  };
  pass(rx_image_link, YES, picture);
  pass(rx_link, YES, label_or_target);
  // (a link or picture the text ends in the middle of: a station cut it short; no /g)
  pass(rx_image_cut, NO, picture);
  pass(rx_link_cut, NO, label_or_target);
  pass(rx_angle_label, YES, ^NSString *(NSTextCheckingResult *m, NSString *in) { return sf_group(m, in, 2) ?: @""; });
  pass(rx_angle, YES, to_link);
  pass(rx_angle_label_cut, NO, ^NSString *(NSTextCheckingResult *m, NSString *in) { return sf_group(m, in, 1) ?: @""; });
  pass(rx_angle_cut, NO, to_link);
  pass(rx_channel, YES, ^NSString *(NSTextCheckingResult *m, NSString *in) { return [@"#" stringByAppendingString:sf_group(m, in, 1) ?: @""]; });
  pass(rx_user, YES, ^NSString *(NSTextCheckingResult *m, NSString *in) { return [@"@" stringByAppendingString:sf_group(m, in, 1) ?: @""]; });
  pass(rx_here, YES, ^NSString *(NSTextCheckingResult *m, NSString *in) { return [@"@" stringByAppendingString:sf_group(m, in, 1) ?: @""]; });
  pass(rx_url, YES, to_link);
  pass(rx_strong, YES, ^NSString *(NSTextCheckingResult *m, NSString *in) { return sf_group(m, in, 2) ?: @""; });
  pass(rx_em, YES, ^NSString *(NSTextCheckingResult *m, NSString *in) { return [(sf_group(m, in, 1) ?: @"") stringByAppendingString:sf_group(m, in, 3) ?: @""]; });
  pass(rx_escape, YES, ^NSString *(NSTextCheckingResult *m, NSString *in) { return sf_group(m, in, 1) ?: @""; });
  cur = sf_replace_literal(cur, @"&lt;", @"<");
  cur = sf_replace_literal(cur, @"&gt;", @">");
  cur = sf_replace_literal(cur, @"&amp;", @"&");
  return cur;
}

// A message's text as plain words on a line (shared/plain.ts plainText).
static NSString *sf_plain_text(NSString *text, NSString *link, NSString *image, NSString *file) {
  NSMutableArray<NSString *> *lines = [NSMutableArray new];
  for (NSString *l in sf_split_literal(text, @"\n")) {
    if (sf_test(rx_fence, l) || sf_test(rx_rule, l)) continue;
    NSString *s = l;
    s = sf_replace(rx_heading, s, NO, ^NSString *(NSTextCheckingResult *m) { (void)m; return @""; });
    s = sf_replace(rx_bullet, s, NO, ^NSString *(NSTextCheckingResult *m) { (void)m; return @""; });
    NSString *row = s;
    s = sf_replace(rx_row, row, NO, ^NSString *(NSTextCheckingResult *m) {
      NSMutableArray<NSString *> *cells = [NSMutableArray new];
      for (NSString *c in sf_split_literal(sf_group(m, row, 1) ?: @"", @"|")) [cells addObject:sf_trim(c)];
      return [cells componentsJoinedByString:@" "];
    });
    s = sf_replace(rx_hrule, s, NO, ^NSString *(NSTextCheckingResult *m) { (void)m; return @""; });
    [lines addObject:s];
  }
  // Code keeps its letters as they are: only what is outside it loses marks. Each code span (and any letter of the
  // private use area already there) stands as one such letter while the marks go, and is put back after.
  NSMutableArray<NSString *> *kept = [NSMutableArray new];
  NSString *joined = [lines componentsJoinedByString:@"\n"];
  const NSUInteger held_from = 0xE000, held_last = 0xF8FF;
  NSString *held = sf_replace(rx_held, joined, YES, ^NSString *(NSTextCheckingResult *m) {
    NSString *code = sf_group(m, joined, 2);
    // (past the area's last letter, code loses its marks too)
    if (kept.count > held_last - held_from) return code ?: @"";
    [kept addObject:code ?: [joined substringWithRange:m.range]];
    unichar letter = (unichar)(held_from + kept.count - 1);
    return [NSString stringWithCharacters:&letter length:1];
  });
  NSString *marked = sf_marks_of(held, link, image, file);
  NSMutableString *out = [NSMutableString stringWithCapacity:marked.length];
  NSUInteger from = 0;
  for (NSUInteger i = 0; i < marked.length; i++) {
    unichar c = [marked characterAtIndex:i];
    if (c < held_from || c > held_last || c - held_from >= kept.count) continue;
    [out appendString:[marked substringWithRange:NSMakeRange(from, i - from)]];
    [out appendString:kept[c - held_from]];
    from = i + 1;
  }
  [out appendString:[marked substringFromIndex:from]];
  return out;
}

// ---- client/i18n/brand.ts ----

// The host of `origin` as `new URL(origin).hostname` says it (lower case), or `origin` as it is where it is no URL.
static NSString *sf_host(NSString *origin) {
  NSString *s = origin;
  for (NSString *c in @[ @"\t", @"\n", @"\r" ]) s = sf_replace_literal(s, c, @"");
  NSUInteger a = 0, z = s.length;
  while (a < z && [s characterAtIndex:a] <= 0x20) a++;
  while (z > a && [s characterAtIndex:z - 1] <= 0x20) z--;
  NSString *url = [s substringWithRange:NSMakeRange(a, z - a)];
  // (a scheme, then its colon)
  NSUInteger i = 0;
  while (i < url.length) {
    unichar c = [url characterAtIndex:i];
    BOOL letter = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
    BOOL more = letter || (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.';
    if (!(i == 0 ? letter : more)) break;
    i++;
  }
  if (i == 0 || i >= url.length || [url characterAtIndex:i] != ':') return origin;
  NSString *rest = [url substringFromIndex:i + 1];
  if (!sf_has_prefix(rest, @"//") && !sf_has_prefix(rest, @"\\\\")) return @"";
  rest = [rest substringFromIndex:2];
  NSUInteger end = rest.length;
  for (NSUInteger j = 0; j < rest.length; j++) {
    unichar c = [rest characterAtIndex:j];
    if (c == '/' || c == '\\' || c == '?' || c == '#') { end = j; break; }
  }
  NSString *authority = [rest substringToIndex:end];
  NSRange at = [authority rangeOfString:@"@" options:NSBackwardsSearch | NSLiteralSearch];
  NSString *host = at.location == NSNotFound ? authority : [authority substringFromIndex:at.location + 1];
  if (sf_has_prefix(host, @"[")) {
    NSRange close = [host rangeOfString:@"]" options:NSLiteralSearch];
    host = close.location == NSNotFound ? host : [host substringToIndex:close.location + 1];
  } else {
    NSRange colon = [host rangeOfString:@":" options:NSLiteralSearch];
    if (colon.location != NSNotFound) host = [host substringToIndex:colon.location];
  }
  return host.lowercaseString;
}

static BOOL sf_is_monoid(NSString *origin) {
  NSString *host = sf_host(origin);
  for (NSString *zone in @[ @"monoid.build", @"monoid.zone" ]) {
    if ([host isEqualToString:zone] || sf_has_suffix(host, [@"." stringByAppendingString:zone])) return YES;
  }
  return NO;
}

static NSString *sf_branded(NSString *text, BOOL monoid) {
  if (!monoid) return text;
  NSString *named = sf_replace(rx_still_name, text, YES, ^NSString *(NSTextCheckingResult *m) { (void)m; return @"monoid"; });
  return sf_replace(rx_still_command, named, YES, ^NSString *(NSTextCheckingResult *m) { (void)m; return @"monoid"; });
}

// ---- JSON.parse ----

// Foundation's NSJSONSerialization is not JSON.parse: it drops a U+FEFF that begins a string (even one escaped), and it
// reads numbers through decimals. The rule is the web's, so its JSON is read as the web's is: strict JSON as the text
// (UTF-16) stands, numbers as doubles, the last of a name given twice kept, a string's lone surrogates left as they are.

typedef struct {
  const unichar *s;
  NSUInteger n, i;
} SFJSON;

// (past this a code is no code the rule takes, and a stack is not to be run down by one)
#define SF_JSON_DEPTH 32
// (the most UTF-16 units read: a words file is some 200 KB, a code the cloud sends at most 2 KB)
#define SF_JSON_MAX 1048576
#define SF_CODE_MAX 8192

static id sf_json_value(SFJSON *j, int depth);

static void sf_json_space(SFJSON *j) {
  while (j->i < j->n && (j->s[j->i] == ' ' || j->s[j->i] == '\t' || j->s[j->i] == '\n' || j->s[j->i] == '\r')) j->i++;
}

static int sf_hex4(SFJSON *j) {
  if (j->i + 4 > j->n) return -1;
  int v = 0;
  for (int k = 0; k < 4; k++) {
    unichar c = j->s[j->i + k];
    int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
    if (d < 0) return -1;
    v = v * 16 + d;
  }
  j->i += 4;
  return v;
}

// A string, from after its opening quote.
static NSString *sf_json_string(SFJSON *j) {
  NSMutableData *out = [NSMutableData data];
  NSUInteger run = j->i;
  for (;;) {
    if (j->i >= j->n) return nil;
    unichar c = j->s[j->i];
    if (c < 0x20) return nil;
    if (c != '"' && c != '\\') {
      j->i++;
      continue;
    }
    [out appendBytes:j->s + run length:(j->i - run) * sizeof(unichar)];
    j->i++;
    if (c == '"') break;
    if (j->i >= j->n) return nil;
    unichar e = j->s[j->i++], put = 0;
    switch (e) {
      case '"': case '\\': case '/': put = e; break;
      case 'b': put = '\b'; break;
      case 'f': put = '\f'; break;
      case 'n': put = '\n'; break;
      case 'r': put = '\r'; break;
      case 't': put = '\t'; break;
      case 'u': {
        int v = sf_hex4(j);
        if (v < 0) return nil;
        put = (unichar)v;
        break;
      }
      default: return nil;
    }
    [out appendBytes:&put length:sizeof(unichar)];
    run = j->i;
  }
  return [NSString stringWithCharacters:out.bytes length:out.length / sizeof(unichar)];
}

static BOOL sf_json_digits(SFJSON *j) {
  NSUInteger from = j->i;
  while (j->i < j->n && j->s[j->i] >= '0' && j->s[j->i] <= '9') j->i++;
  return j->i > from;
}

static NSNumber *sf_json_number(SFJSON *j) {
  NSUInteger from = j->i;
  if (j->i < j->n && j->s[j->i] == '-') j->i++;
  if (j->i < j->n && j->s[j->i] == '0') {
    j->i++;
  } else if (!sf_json_digits(j)) {
    return nil;
  }
  if (j->i < j->n && j->s[j->i] == '.') {
    j->i++;
    if (!sf_json_digits(j)) return nil;
  }
  if (j->i < j->n && (j->s[j->i] == 'e' || j->s[j->i] == 'E')) {
    j->i++;
    if (j->i < j->n && (j->s[j->i] == '+' || j->s[j->i] == '-')) j->i++;
    if (!sf_json_digits(j)) return nil;
  }
  char text[512];
  NSUInteger len = j->i - from;
  if (len >= sizeof text) return nil;
  for (NSUInteger k = 0; k < len; k++) text[k] = (char)j->s[from + k];
  text[len] = 0;
  return @(strtod(text, NULL));
}

static BOOL sf_json_word(SFJSON *j, const char *word) {
  NSUInteger len = strlen(word);
  if (j->i + len > j->n) return NO;
  for (NSUInteger k = 0; k < len; k++) {
    if (j->s[j->i + k] != (unichar)word[k]) return NO;
  }
  j->i += len;
  return YES;
}

static id sf_json_value(SFJSON *j, int depth) {
  if (depth > SF_JSON_DEPTH) return nil;
  sf_json_space(j);
  if (j->i >= j->n) return nil;
  unichar c = j->s[j->i];
  if (c == '{') {
    j->i++;
    NSMutableDictionary *o = [NSMutableDictionary new];
    sf_json_space(j);
    if (j->i < j->n && j->s[j->i] == '}') {
      j->i++;
      return o;
    }
    for (;;) {
      sf_json_space(j);
      if (j->i >= j->n || j->s[j->i] != '"') return nil;
      j->i++;
      NSString *name = sf_json_string(j);
      if (!name) return nil;
      sf_json_space(j);
      if (j->i >= j->n || j->s[j->i] != ':') return nil;
      j->i++;
      id v = sf_json_value(j, depth + 1);
      if (!v) return nil;
      o[name] = v;
      sf_json_space(j);
      if (j->i >= j->n) return nil;
      unichar d = j->s[j->i++];
      if (d == '}') return o;
      if (d != ',') return nil;
    }
  }
  if (c == '[') {
    j->i++;
    NSMutableArray *a = [NSMutableArray new];
    sf_json_space(j);
    if (j->i < j->n && j->s[j->i] == ']') {
      j->i++;
      return a;
    }
    for (;;) {
      id v = sf_json_value(j, depth + 1);
      if (!v) return nil;
      [a addObject:v];
      sf_json_space(j);
      if (j->i >= j->n) return nil;
      unichar d = j->s[j->i++];
      if (d == ']') return a;
      if (d != ',') return nil;
    }
  }
  if (c == '"') {
    j->i++;
    return sf_json_string(j);
  }
  if (c == 't') return sf_json_word(j, "true") ? (id)kCFBooleanTrue : nil;
  if (c == 'f') return sf_json_word(j, "false") ? (id)kCFBooleanFalse : nil;
  if (c == 'n') return sf_json_word(j, "null") ? (id)NSNull.null : nil;
  return sf_json_number(j);
}

// `text` as JSON.parse reads it, nil where it throws.
id sf_json_parse(NSString *text) {
  NSUInteger n = text.length;
  if (n > SF_JSON_MAX) return nil;
  unichar *buf = malloc((n + 1) * sizeof(unichar));
  if (!buf) return nil;
  [text getCharacters:buf range:NSMakeRange(0, n)];
  SFJSON j = { buf, n, 0 };
  id v = sf_json_value(&j, 1);
  sf_json_space(&j);
  if (j.i != j.n) v = nil;
  free(buf);
  return v;
}

// ---- web/src/push-notice.ts ----

static BOOL sf_is_bool(id v) {
  return [v isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)v) == CFBooleanGetTypeID();
}

static BOOL sf_wrappers_complete(id words) {
  if (![words isKindOfClass:NSDictionary.class]) return NO;
  for (NSString *key in @[ @"cloud.notice.block", @"cloud.notice.failed", @"cloud.notice.plain.link", @"cloud.notice.plain.image", @"cloud.notice.plain.file" ]) {
    id w = words[key];
    if (![w isKindOfClass:NSString.class] || sf_trim(w).length == 0) return NO;
  }
  // (a block's and a failure's words are the line the notice is said in: one without the text says nothing of it)
  for (NSString *key in @[ @"cloud.notice.block", @"cloud.notice.failed" ]) {
    if ([words[key] rangeOfString:@"{text}" options:NSLiteralSearch].location == NSNotFound) return NO;
  }
  return YES;
}

// The text of one entry of the words: a string, or the `other` (and `one`, where given) of a plural, each a string; nil
// for any other shape.
static BOOL sf_entry_ok(id found) {
  if ([found isKindOfClass:NSString.class]) return YES;
  if (![found isKindOfClass:NSDictionary.class]) return NO;
  if (![found[@"other"] isKindOfClass:NSString.class]) return NO;
  return found[@"one"] == nil || [found[@"one"] isKindOfClass:NSString.class];
}

// The words for `key`, `{names}` filled once; its `one` form where `n` is 1. Nil where the words have none that says
// something (a missing or odd entry, a blank text): never the key shown in its place.
static NSString *sf_tr(NSDictionary *words, NSString *key, NSDictionary<NSString *, NSString *> *args, NSNumber *monoid) {
  id found = words[key];
  if (!sf_entry_ok(found)) return nil;
  NSString *text;
  if ([found isKindOfClass:NSString.class]) {
    text = found;
  } else {
    NSString *n = args ? args[@"n"] : nil;
    id one = n != nil && [sf_trim(n) isEqualToString:@"1"] ? found[@"one"] : nil;
    text = [one isKindOfClass:NSString.class] ? one : found[@"other"];
  }
  if (sf_trim(text).length == 0) return nil;
  if (monoid != nil) text = sf_branded(text, monoid.boolValue);
  if (!args) return text;
  NSString *source = text;
  return sf_replace(rx_fill, source, YES, ^NSString *(NSTextCheckingResult *m) {
    NSString *name = sf_group(m, source, 1);
    NSString *value = args[name];
    return value ?: [source substringWithRange:m.range];
  });
}

// The `{names}` the words of `key` take, each once, sorted: nil where the catalog lacks it.
static NSArray<NSString *> *sf_names(NSDictionary *words, NSString *key) {
  id found = words[key];
  if (!sf_entry_ok(found)) return nil;
  NSMutableArray<NSString *> *texts = [NSMutableArray new];
  if ([found isKindOfClass:NSString.class]) {
    [texts addObject:found];
  } else if ([found isKindOfClass:NSDictionary.class]) {
    for (id v in [found allValues]) {
      if ([v isKindOfClass:NSString.class]) [texts addObject:v];
    }
  }
  NSMutableSet<NSString *> *names = [NSMutableSet new];
  for (NSString *t in texts) {
    for (NSTextCheckingResult *m in [rx_names matchesInString:t options:0 range:NSMakeRange(0, t.length)]) [names addObject:[t substringWithRange:[m rangeAtIndex:1]]];
  }
  return [names.allObjects sortedArrayUsingSelector:@selector(compare:)];
}

static BOOL sf_valid(NSDictionary *words, id c, int depth);

static BOOL sf_arg_valid(NSDictionary *words, id v, int depth) {
  if ([v isKindOfClass:NSString.class]) return YES;
  if (sf_is_bool(v)) return NO;
  if ([v isKindOfClass:NSNumber.class]) return isfinite([v doubleValue]);
  if (![v isKindOfClass:NSDictionary.class]) return NO;
  if (v[@"list"] != nil) {
    id list = v[@"list"];
    if ([v count] != 1 || ![list isKindOfClass:NSArray.class]) return NO;
    for (id s in list) {
      if (![s isKindOfClass:NSString.class]) return NO;
    }
    return YES;
  }
  return sf_valid(words, v, depth);
}

// Whether `c` is a code of the catalog a push carries: only `key` and `args`, the key one the catalog says, its args named
// exactly as its words name them, their values text, numbers, lists of text or codes of the same.
static BOOL sf_valid(NSDictionary *words, id c, int depth) {
  if (depth > 4 || ![c isKindOfClass:NSDictionary.class]) return NO;
  for (id member in [c allKeys]) {
    if (![member isEqual:@"key"] && ![member isEqual:@"args"]) return NO;
  }
  NSString *key = c[@"key"];
  if (![key isKindOfClass:NSString.class] || !sf_test(rx_key, key)) return NO;
  NSArray<NSString *> *want = sf_names(words, key);
  if (want == nil) return NO;
  id args = c[@"args"];
  if (args == nil) return want.count == 0;
  if (![args isKindOfClass:NSDictionary.class]) return NO;
  NSDictionary *given = args;
  if (given.count == 0 || given.count != want.count) return NO;
  for (NSString *name in want) {
    if (given[name] == nil) return NO;
  }
  for (id v in given.allValues) {
    if (!sf_arg_valid(words, v, depth + 1)) return NO;
  }
  return YES;
}

// What the code says: its values first (a nested code said, a list joined, a number as text), then its words.
static NSString *sf_said(NSDictionary *words, NSDictionary *c, NSNumber *monoid) {
  NSMutableDictionary<NSString *, NSString *> *args = [NSMutableDictionary new];
  NSDictionary *given = c[@"args"];
  for (NSString *name in given) {
    id v = given[name];
    NSString *text;
    if ([v isKindOfClass:NSString.class]) {
      text = v;
    } else if ([v isKindOfClass:NSNumber.class]) {
      text = sf_js_number_string([v doubleValue]);
    } else if (v[@"list"] != nil) {
      NSString *separator = sf_tr(words, @"station.list.separator", nil, monoid);
      if (!separator) return nil;
      text = [v[@"list"] componentsJoinedByString:separator];
    } else {
      text = sf_said(words, v, monoid);
    }
    if (!text) return nil;
    args[name] = text;
  }
  return sf_tr(words, c[@"key"], args.count > 0 ? args : nil, monoid);
}

// One line, at most 140 code points including the ellipsis, as in shared/plain.ts `noticeLine`.
static NSString *sf_line(NSString *text) {
  NSString *flat = sf_trim(sf_replace(rx_spaces, text, YES, ^NSString *(NSTextCheckingResult *m) { (void)m; return @" "; }));
  const NSUInteger max = 140;
  NSUInteger count = 0, at = 0;
  while (at < flat.length && count < max) {
    unichar c = [flat characterAtIndex:at];
    at += (c >= 0xD800 && c <= 0xDBFF && at + 1 < flat.length && [flat characterAtIndex:at + 1] >= 0xDC00 && [flat characterAtIndex:at + 1] <= 0xDFFF) ? 2 : 1;
    count++;
  }
  if (at == flat.length) return flat;
  // Match the web's grapheme boundaries, including Thai and Lao spacing marks.
  NSString *prefix = [flat substringToIndex:at];
  NSUInteger cut = 0;
  for (NSTextCheckingResult *cluster in [rx_grapheme matchesInString:prefix options:0 range:NSMakeRange(0, at)]) {
    NSUInteger start = cluster.range.location;
    if (start > 0 && [prefix characterAtIndex:start - 1] != ' ') cut = start;
  }
  return [[prefix substringToIndex:cut] stringByAppendingString:@"…"];
}

NSString *sf_push_body(NSString *kind, NSString *codeText, NSDictionary *words, NSString *lang, NSString *origin) {
  (void)lang;
  if (![kind isKindOfClass:NSString.class] || ![codeText isKindOfClass:NSString.class]) return nil;
  if (![kind isEqualToString:@"block"] && ![kind isEqualToString:@"failed"]) return nil;
  sf_rules();
  if (!sf_rules_ok) return nil;
  // (never the key itself shown for a word the catalog lacks)
  if (!sf_wrappers_complete(words)) return nil;
  if (codeText.length > SF_CODE_MAX) return nil;
  id code = sf_json_parse(codeText);
  if (!sf_valid(words, code, 1)) return nil;
  NSNumber *monoid = @(sf_is_monoid(origin ?: @""));
  NSString *all = sf_said(words, code, monoid);
  if (!all) return nil;
  // (what a failure means comes first; what it quotes of what failed follows, for the chat)
  NSString *plain = [kind isEqualToString:@"failed"] ? sf_trim(sf_split_literal(all, @"\n\n").firstObject) : all;
  NSString *link = sf_tr(words, @"cloud.notice.plain.link", nil, nil), *image = sf_tr(words, @"cloud.notice.plain.image", nil, nil), *file = sf_tr(words, @"cloud.notice.plain.file", nil, nil);
  if (!link || !image || !file) return nil;
  NSString *text = sf_plain_text(plain, link, image, file);
  NSString *wrapped = sf_tr(words, [kind isEqualToString:@"block"] ? @"cloud.notice.block" : @"cloud.notice.failed", @{ @"text" : text }, nil);
  NSString *out = wrapped ? sf_line(wrapped) : nil;
  return out.length == 0 ? nil : out;
}

NSDictionary *sf_push_words_load(NSString *dir, NSString *lang) {
  if (![@[ @"zh", @"zh-TW", @"en", @"ja", @"ko" ] containsObject:lang ?: @""] || dir.length == 0) return nil;
  NSString *text = [NSString stringWithContentsOfFile:[dir stringByAppendingFormat:@"/%@.json", lang] encoding:NSUTF8StringEncoding error:nil];
  id words = text ? sf_json_parse(text) : nil;
  return sf_wrappers_complete(words) ? words : nil;
}

NSString *sf_push_lang_of(NSString *locale) {
  NSString *l = sf_replace_literal(sf_trim(locale ?: @"").lowercaseString, @"_", @"-");
  if (l.length == 0) return @"zh";
  if (sf_has_prefix(l, @"zh-hans")) return @"zh";
  if (sf_has_prefix(l, @"zh-hant") || [l isEqualToString:@"zh-tw"] || [l isEqualToString:@"zh-hk"] || [l isEqualToString:@"zh-mo"] || sf_has_prefix(l, @"zh-tw-") || sf_has_prefix(l, @"zh-hk-") || sf_has_prefix(l, @"zh-mo-")) return @"zh-TW";
  if (sf_has_prefix(l, @"zh")) return @"zh";
  if ([l isEqualToString:@"ja"] || sf_has_prefix(l, @"ja-")) return @"ja";
  if ([l isEqualToString:@"ko"] || sf_has_prefix(l, @"ko-")) return @"ko";
  return @"en";
}

NSString *sf_notify_lang(NSString *group, NSString *pushed, NSString *device) {
  if ([group isKindOfClass:NSString.class] && group.length > 0) {
    return sf_push_lang_of([group isEqualToString:@"system"] ? device : group);
  }
  if ([pushed isKindOfClass:NSString.class] && pushed.length > 0) return sf_push_lang_of(pushed);
  return sf_push_lang_of(device);
}
