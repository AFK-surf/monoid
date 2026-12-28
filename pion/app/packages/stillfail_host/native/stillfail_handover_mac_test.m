// stillfail_handover_apple.m between real processes, each signed as the case has it (ad hoc: no certificate, no team):
//   clang -fobjc-arc -I<pion/app/native> -framework Cocoa -framework Security stillfail_handover_mac_test.m -o t && ./t
// Copies of this program are signed under each app's identifier, and what each is held to is the exact copy, as a
// released app is held to its team. So an impostor is one with the very identifier and another signature.
#define SF_HANDOVER_TEST 1
#include "stillfail_handover_apple.m"
#include <assert.h>

static NSString *env_of(const char *name) { return @(getenv(name) ?: ""); }
static NSString *ho_me(void) { return env_of("HO_ME"); }
static NSString *ho_base(void) { return env_of("HO_BASE"); }
// (as made by the parent, by identifier)
static NSString *ho_requirement(NSString *identifier) { return ho_parse(env_of("HO_REQ"))[identifier]; }

void invar_host_app_calls_utf8(invar_app_said_utf8_fn said, invar_app_tell_utf8_fn tell) { (void)said; (void)tell; }

static void tell(const char *name, NSString *arg) {
  NSData *d = [arg dataUsingEncoding:NSUTF8StringEncoding];
  assert(sf_handover_tell_utf8(name, strlen(name), d.bytes, d.length) == 1);
}

static NSString *json(NSDictionary *o) {
  return [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:o options:0 error:nil] encoding:NSUTF8StringEncoding];
}

// What a child says, a line each; still.fail's answers what it is asked, as its core would.
void mb_post(const char *channel, const char *text, size_t len, const uint8_t *bytes, size_t blen) {
  (void)bytes; (void)blen;
  assert(!strcmp(channel, "handover"));
  NSString *said = [[NSString alloc] initWithBytes:text length:len encoding:NSUTF8StringEncoding];
  NSDictionary *e = ho_parse(said);
  printf("%s %s\n", ho_text(e, @"event").UTF8String,
         [NSString stringWithFormat:@"%@%@%@%@%@", ho_text(e, @"intent"), ho_text(e, @"request"), ho_text(e, @"answer"), ho_text(e, @"why"), ho_text(e, @"id")].UTF8String);
  fflush(stdout);
  if (![ho_text(e, @"event") isEqualToString:@"request"]) return;
  NSString *asked = ho_text(e, @"request");
  tell("handover.answer", json([asked isEqualToString:@"no"] ? @{@"key" : ho_text(e, @"key"), @"error" : @"handover_none"}
                                                             : @{@"key" : ho_text(e, @"key"), @"answer" : [@"for " stringByAppendingString:asked]}));
}

static int child(NSString *role) {
  if ([role isEqualToString:@"gives"]) {
    tell("handover.give", json(@{@"intent" : @"i-1 \"聊\"", @"id" : @""}));
    puts("up");
    fflush(stdout);
    // (the main queue is run, as the app's is)
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      char line[64];
      while (fgets(line, sizeof line, stdin)) {
        if (!strncmp(line, "stop", 4)) tell("handover.give", @"");
        dispatch_sync(ho_queue(), ^{});
        puts("did");
        fflush(stdout);
      }
      exit(0);
    });
    dispatch_main();
  }
  if ([role isEqualToString:@"takes"]) ho_take();
  else if ([role isEqualToString:@"done"]) (void)ho_exchange(@{@"op" : @"done", @"id" : @"r-1"}, NO);
  else ho_ask(role);
  puts("end");
  return 0;
}

static NSString *run(NSString *program, NSArray *args) {
  NSTask *t = [NSTask new];
  NSPipe *out = [NSPipe pipe];
  t.executableURL = [NSURL fileURLWithPath:program];
  t.arguments = args;
  t.standardOutput = out;
  t.standardError = out;
  assert([t launchAndReturnError:nil]);
  NSData *d = [out.fileHandleForReading readDataToEndOfFile];
  [t waitUntilExit];
  NSString *said = [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] ?: @"";
  if (t.terminationStatus != 0) printf("%s: %s\n", program.UTF8String, said.UTF8String);
  assert(t.terminationStatus == 0);
  return said;
}

static NSString *copy_signed(NSString *dir, NSString *name, NSString *identifier, NSArray *more) {
  NSString *to = [dir stringByAppendingPathComponent:name];
  assert([NSFileManager.defaultManager copyItemAtPath:NSBundle.mainBundle.executablePath toPath:to error:nil]);
  (void)run(@"/usr/bin/codesign", [@[ @"--force", @"--sign", @"-", @"--identifier", identifier ] arrayByAddingObjectsFromArray:[more arrayByAddingObject:to]]);
  return to;
}

static NSString *exactly(NSString *program, NSString *identifier) {
  SecStaticCodeRef file = NULL;
  CFDictionaryRef info = NULL;
  assert(SecStaticCodeCreateWithPath((__bridge CFURLRef)[NSURL fileURLWithPath:program], kSecCSDefaultFlags, &file) == errSecSuccess);
  assert(SecCodeCopySigningInformation(file, kSecCSDefaultFlags, &info) == errSecSuccess);
  NSData *hash = ((__bridge NSDictionary *)info)[(__bridge id)kSecCodeInfoUnique];
  NSMutableString *hex = [NSMutableString string];
  for (NSUInteger i = 0; i < hash.length; i++) [hex appendFormat:@"%02x", ((const uint8_t *)hash.bytes)[i]];
  CFRelease(info);
  CFRelease(file);
  return [NSString stringWithFormat:@"identifier \"%@\" and cdhash H\"%@\"", identifier, hex];
}

static void says(NSString *program, NSString *me, NSString *role, NSString *want) {
  setenv("HO_ME", me.UTF8String, 1);
  NSString *got = run(program, @[ role ]);
  if (![got isEqualToString:want]) {
    printf("%s %s: %s(expected %s)\n", program.lastPathComponent.UTF8String, role.UTF8String, got.UTF8String, want.UTF8String);
    exit(1);
  }
}

static NSTask *serve(NSString *program, NSString *me, NSPipe *in, NSPipe *out) {
  setenv("HO_ME", me.UTF8String, 1);
  NSTask *t = [NSTask new];
  t.executableURL = [NSURL fileURLWithPath:program];
  t.arguments = @[ @"gives" ];
  t.standardInput = in;
  t.standardOutput = out;
  assert([t launchAndReturnError:nil]);
  (void)[out.fileHandleForReading availableData];
  dispatch_sync(ho_queue(), ^{});
  usleep(300000);
  return t;
}

static NSString *over(NSTask *t, NSPipe *in, NSPipe *out) {
  [in.fileHandleForWriting closeFile];
  NSData *d = [out.fileHandleForReading readDataToEndOfFile];
  [t waitUntilExit];
  return [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding];
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc > 1) return child(@(argv[1]));
    char base[] = "/tmp/sfho-XXXXXX";
    assert(mkdtemp(base));
    NSString *dir = @(base), *still = @"fail.still.desktop.beta", *monoid = @"build.monoid.desktop.beta";
    NSString *stillfail = copy_signed(dir, @"still", still, @[]), *theirs = copy_signed(dir, @"monoid", monoid, @[]);
    // (the very identifiers, signed otherwise; and another of the team's programs)
    NSString *fake_monoid = copy_signed(dir, @"fake-monoid", monoid, @[ @"--options", @"kill" ]);
    NSString *fake_still = copy_signed(dir, @"fake-still", still, @[ @"--options", @"kill" ]);
    NSString *helper = copy_signed(dir, @"helper", @"fail.still.helper", @[]);
    setenv("HO_BASE", base, 1);
    setenv("HO_REQ", json(@{still : exactly(stillfail, still), monoid : exactly(theirs, monoid)}).UTF8String, 1);

    says(theirs, monoid, @"takes", @"end\n"); // (nobody listens)

    NSPipe *in = [NSPipe pipe], *out = [NSPipe pipe];
    NSTask *t = serve(stillfail, still, in, out);
    says(theirs, monoid, @"takes", @"intent i-1 \"聊\"\nend\n");
    says(fake_monoid, monoid, @"takes", @"end\n");
    says(fake_monoid, monoid, @"done", @"end\n");
    says(helper, monoid, @"takes", @"end\n");
    says(theirs, monoid, @"r-1", @"answer for r-1\nend\n");
    says(theirs, monoid, @"no", @"failed handover_none\nend\n");
    says(fake_monoid, monoid, @"r-2", @"failed handover_no_answer\nend\n");
    says(theirs, monoid, @"done", @"end\n");
    // (nothing kept any more: nobody listens, no file left to say so)
    [in.fileHandleForWriting writeData:[@"stop\n" dataUsingEncoding:NSUTF8StringEncoding]];
    usleep(300000);
    says(theirs, monoid, @"takes", @"end\n");
    assert(access([dir stringByAppendingFormat:@"/%@.handover/s", still].fileSystemRepresentation, F_OK) != 0);
    // (what still.fail itself heard: none of the others)
    NSString *heard = over(t, in, out);
    if (![heard isEqualToString:@"request r-1\nrequest no\ndone r-1\ndid\n"]) {
      printf("still.fail heard: %s\n", heard.UTF8String);
      return 1;
    }

    // (somebody else in still.fail's place: told nothing, not even the request)
    in = [NSPipe pipe];
    out = [NSPipe pipe];
    t = serve(fake_still, still, in, out);
    says(theirs, monoid, @"takes", @"end\n");
    says(theirs, monoid, @"r-3", @"failed handover_no_answer\nend\n");
    heard = over(t, in, out);
    if (heard.length) {
      printf("an impostor heard: %s\n", heard.UTF8String);
      return 1;
    }
    [NSFileManager.defaultManager removeItemAtPath:dir error:nil];
    puts("stillfail_handover_mac_test: ok");
  }
  return 0;
}
