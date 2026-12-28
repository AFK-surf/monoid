// A web page opened in the person's own browser on macOS, past one of the same browser that runs with no window.
//
// A station runs a Chrome of its own (`--headless=new` on a profile of its own, station/src/browser/chrome.ts), which
// macOS takes for the person's: the same bundle, a running app as any. A page handed to the system (`open <url>`,
// NSWorkspace's openURL) then goes to whichever of the two it picks, and one gone to the station's is seen by nobody:
// 登录 pressed, and nothing came.
//
// So while such a one runs, the browser is started again with the page as its argument: a browser of Chromium's hands
// it to the one running on the person's own profile, or is that one where none runs. In every other case nothing is
// done here (0), and the page goes out as the framework sends it (src/person_browser.pion).
//
// Define `SF_BROWSER_PURE` in unit tests (`stillfail_browser_mac_test.m`): what is decided, with nothing opened.
#import <Foundation/Foundation.h>
#include <TargetConditionals.h>

#if !TARGET_OS_IPHONE

#import <AppKit/AppKit.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>

// Whether a process's arguments (`KERN_PROCARGS2`: argc, the program's path, NULs, then argv and the environment, each
// ended by a NUL) are those of a browser with no window on a profile of its own. Both are asked for: one with no window
// on the person's own profile is the one a second start would hand the page to. The environment is never read.
static bool sf_browser_args_hidden(const char *buf, size_t n) {
  int argc = 0;
  if (!buf || n <= sizeof argc) return false;
  memcpy(&argc, buf, sizeof argc);
  const char *p = buf + sizeof argc, *end = buf + n;
  while (p < end && *p) p++;
  while (p < end && !*p) p++;
  bool headless = false, profile = false;
  for (int i = 0; i < argc && p < end; i++) {
    size_t len = strnlen(p, (size_t)(end - p));
    if (len == (size_t)(end - p)) break;  // (cut short: not a whole argument)
    if (i > 0) {
      if (!strcmp(p, "--headless") || !strncmp(p, "--headless=", 11)) headless = true;
      if (!strncmp(p, "--user-data-dir=", 16) && p[16]) profile = true;
    }
    p += len + 1;
  }
  return headless && profile;
}

static bool sf_browser_pid_hidden(pid_t pid) {
  int most = 0;
  size_t n = sizeof most;
  if (sysctl((int[]){CTL_KERN, KERN_ARGMAX}, 2, &most, &n, NULL, 0) != 0 || most <= 0) return false;
  char *buf = malloc((size_t)most);
  if (!buf) return false;
  n = (size_t)most;
  bool hidden = sysctl((int[]){CTL_KERN, KERN_PROCARGS2, pid}, 3, buf, &n, NULL, 0) == 0 && sf_browser_args_hidden(buf, n);
  free(buf);
  return hidden;
}

// A web page's address, its scheme http or https and its host said; nil for anything else (a file, another app's link).
static NSURL *sf_browser_web_url(NSString *s) {
  NSURL *u = s.length ? [NSURL URLWithString:s] : nil;
  NSString *scheme = u.scheme.lowercaseString;
  return u.host.length && ([scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"]) ? u : nil;
}

// A scripted run opens nothing on the machine it runs on: the framework says the page on its log alone.
static bool sf_browser_scripted(const char *(*env)(const char *)) {
  return env("INVAR_SCRIPT") || env("INVAR_DRIVE") || env("INVAR_DRIVE_B64");
}

// The browser to start again for `u`: the one the system would open it in, while one of it runs with no window; nil
// when none does. `person`: the one of it that runs with a window, if any.
static NSURL *sf_browser_past_hidden(NSURL *u, NSRunningApplication **person) {
  NSURL *app = [NSWorkspace.sharedWorkspace URLForApplicationToOpenURL:u];
  NSString *bundle = app ? [NSBundle bundleWithURL:app].bundleIdentifier : nil;
  if (!bundle.length) return nil;
  bool hidden = false;
  for (NSRunningApplication *r in [NSRunningApplication runningApplicationsWithBundleIdentifier:bundle]) {
    if (sf_browser_pid_hidden(r.processIdentifier)) hidden = true;
    else if (person && !*person) *person = r;
  }
  return hidden ? app : nil;
}

#ifndef SF_BROWSER_PURE
static const char *sf_browser_env(const char *name) { return getenv(name); }

// `url` (UTF-8, `n` bytes, not NUL-terminated) opened in the person's browser past a hidden one: 1; 0, nothing done.
int32_t pion_sf_open_past_hidden_browser(const char *url, int64_t n) {
  @autoreleasepool {
    if (!url || n <= 0 || sf_browser_scripted(sf_browser_env)) return 0;
    NSString *s = [[NSString alloc] initWithBytes:url length:(NSUInteger)n encoding:NSUTF8StringEncoding];
    NSURL *u = sf_browser_web_url(s);
    if (!u) return 0;
    if (@available(macOS 10.15, *)) {
      NSRunningApplication *person = nil;
      NSURL *app = sf_browser_past_hidden(u, &person);
      if (!app) return 0;
      // (its host alone on the log: the rest may carry a code or a token)
      fprintf(stdout, "open-url: %s://%s, past a browser with no window\n", u.scheme.UTF8String, u.host.UTF8String);
      fflush(stdout);
      NSWorkspaceOpenConfiguration *how = [NSWorkspaceOpenConfiguration configuration];
      how.createsNewApplicationInstance = YES;
      how.arguments = @[ u.absoluteString ];
      [NSWorkspace.sharedWorkspace openApplicationAtURL:app
                                          configuration:how
                                      completionHandler:^(NSRunningApplication *started, NSError *err) {
                                        (void)started;
                                        // (said alone, never opened again: one that handed its page on and ended at once
                                        // may be told as a failure)
                                        if (err) {
                                          fprintf(stdout, "open-url: %s %ld\n", err.domain.UTF8String, (long)err.code);
                                          fflush(stdout);
                                        }
                                      }];
      [person activateWithOptions:0];
      return 1;
    }
    return 0;
  }
}
#endif

#endif
