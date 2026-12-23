// Unit tests for which browser a page goes to on macOS (stillfail_browser_mac.m): nothing is opened or started.
// Run on macOS (and in pipeline.yml `check-mac`):
//   clang -fobjc-arc -Wall -Wextra -Werror -Wno-unused-function -fsanitize=address,undefined \
//     -framework Foundation -framework AppKit \
//     pion/app/packages/stillfail_host/native/stillfail_browser_mac_test.m -o /tmp/browser_mac_test
//   /tmp/browser_mac_test
//   /tmp/browser_mac_test here   what would be done on this machine now (opens nothing)
#define SF_BROWSER_PURE
#include "stillfail_browser_mac.m"
#include <unistd.h>

static int bad = 0;

static void check(int cond, const char *what) {
  if (!cond) {
    printf("stillfail_browser_mac_test: FAIL: %s\n", what);
    bad++;
  }
}

// a process's arguments as KERN_PROCARGS2 has them; `env` after argv
static NSData *args_of(NSArray<NSString *> *argv, NSArray<NSString *> *env) {
  int argc = (int)argv.count;
  NSMutableData *d = [NSMutableData dataWithBytes:&argc length:sizeof argc];
  [d appendBytes:"/Applications/B.app/Contents/MacOS/B\0\0\0\0" length:40];
  for (NSString *s in [argv arrayByAddingObjectsFromArray:env]) [d appendBytes:s.UTF8String length:strlen(s.UTF8String) + 1];
  return d;
}

static bool hidden(NSArray<NSString *> *argv, NSArray<NSString *> *env) {
  NSData *d = args_of(argv, env);
  return sf_browser_args_hidden(d.bytes, d.length);
}

static void test_args(void) {
  NSString *profile = @"--user-data-dir=/Users/a b/.stillfail/browser/profile";
  check(hidden(@[ @"B", profile, @"--remote-debugging-port=0", @"--headless=new" ], @[]), "a station's browser is hidden");
  check(hidden(@[ @"B", @"--headless", profile ], @[]), "--headless with no value");
  check(!hidden(@[ @"B" ], @[]), "a person's browser");
  check(!hidden(@[ @"B", @"--no-startup-window" ], @[]), "a person's, started with no window yet");
  check(!hidden(@[ @"B", profile ], @[]), "a window on another profile is seen");
  check(!hidden(@[ @"B", @"--headless=new" ], @[]), "no window on the person's own profile: a second start would hand it the page");
  check(!hidden(@[ @"B", @"--headless=new", @"--user-data-dir=" ], @[]), "an empty profile is none");
  check(!hidden(@[ @"B", @"--headlessly", profile ], @[]), "another flag that begins so");
  check(!hidden(@[ @"B" ], @[ @"--headless=new", profile ]), "the environment is not its arguments");
  check(!hidden(@[ @"--headless=new", profile ], @[]), "argv[0] is no flag");

  NSData *d = args_of(@[ @"B", @"--headless=new", profile ], @[]);
  check(!sf_browser_args_hidden(d.bytes, d.length - 1), "arguments cut short");
  for (size_t n = 0; n < d.length; n++) {
    // (each length in memory of its own, so a read past it is caught)
    char *copy = malloc(n ? n : 1);
    memcpy(copy, d.bytes, n);
    check(!sf_browser_args_hidden(copy, n), "no whole arguments, not hidden");
    free(copy);
  }
  check(!sf_browser_args_hidden(NULL, 0), "none");
  check(!sf_browser_pid_hidden(getpid()), "this process, read from the system");
  check(!sf_browser_pid_hidden(-1), "no such process");
}

static void test_urls(void) {
  check(sf_browser_web_url(@"https://app.monoid.build/v1/auth?state=x#y") != nil, "https");
  check(sf_browser_web_url(@"HTTP://127.0.0.1:80/") != nil, "http, its case no matter");
  for (NSString *s in @[ @"", @"file:///etc/hosts", @"mailto:a@b.c", @"slack://open", @"--headless", @"https:", @"/a" ])
    check(sf_browser_web_url(s) == nil, s.UTF8String);
}

static const char *g_set = NULL;
static const char *fake_env(const char *name) { return g_set && !strcmp(name, g_set) ? "1" : NULL; }

static void test_scripted(void) {
  g_set = NULL;
  check(!sf_browser_scripted(fake_env), "a person's run");
  for (NSString *k in @[ @"INVAR_SCRIPT", @"INVAR_DRIVE", @"INVAR_DRIVE_B64" ]) {
    g_set = k.UTF8String;
    check(sf_browser_scripted(fake_env), g_set);
  }
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc > 1 && !strcmp(argv[1], "here")) {
      NSRunningApplication *person = nil;
      NSURL *app = sf_browser_past_hidden([NSURL URLWithString:@"https://example.com/"], &person);
      printf("past a hidden browser: %s; the person's: %d\n", app ? app.path.UTF8String : "no", person ? person.processIdentifier : 0);
      return 0;
    }
    test_args();
    test_urls();
    test_scripted();
    if (!bad) printf("stillfail_browser_mac_test: ok\n");
    return bad ? 1 : 0;
  }
}
