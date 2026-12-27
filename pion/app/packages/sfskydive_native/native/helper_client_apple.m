// still.fail Helper for the app on this Mac (station/native/helper says its requests): put in the place all of a
// person's programs share, started, asked what macOS grants it, and given QCC's pipes. macOS asks about and grants the
// Helper alone, so what is granted is there for the next program it starts, and this app never starts again for it.
//
// Its place is the person's own, which any program of theirs can write: the copy there is started only while it is whole
// as this app's team signed it, and nothing, not its token either, is sent to what answers on its socket before the
// connection's audit token says it is that app. What goes through QCC's pipes (a sign-in's tokens) is this app's and
// QCC's alone: the Helper is handed the far ends and reads nothing of them.
//
// One thread (`hc_keeper`) talks to it, begun as it is first asked for: it holds a `watch` open while something is wanted
// (QCC to begin, its window up) and for `HC_KEPT_MS` after, so a Helper nobody needs ends by itself. The app's 权限 page and
// QCC's start both read what that thread heard last.
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <TargetConditionals.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include "helper_client.h"

#if !TARGET_OS_IPHONE

extern void pion_skydive_post(const char *channel, const char *json, size_t len);

#define HC_ID @"fail.still.helper"
#define HC_KEPT_MS (10 * 60 * 1000)
#define HC_START_MS 20000

enum { HC_CAPTURE = 1, HC_CONTROL = 2, HC_MICROPHONE = 4, HC_ALL = 7 };
// How a grant stands, as the page reads it.
enum { HC_UNKNOWN = 0, HC_DEFAULT, HC_DENIED, HC_GRANTED };
// What QCC's start waits on (`pion_qcc_standing`): the grants missing as bits, or
enum { HC_FAILED = -2, HC_NOT_YET = -1 };
// What became of asking for QCC's program (`pion_qcc_open`), beside 1.
enum { HC_AWAY = 0, HC_NOT_OURS = -1, HC_NO_START = -2 };

static pthread_mutex_t hc_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t hc_turned = PTHREAD_COND_INITIALIZER;
static int hc_state[3];            // (capture, control, microphone)
static int hc_control_chosen;      // macOS 27.3+: control allowed for chosen apps alone
static int hc_standing = HC_NOT_YET;
static int hc_wanted;              // QCC's starts waiting now
static int hc_presses;             // a person's asking for it, or to try again, so far
static int hc_kick;                // something for the keeper to do
static int hc_connected;           // its watch is open
static int hc_looked_at;           // seconds (monotonic) of the last look, 0 none
static int hc_wake[2] = {-1, -1};  // (the keeper out of its poll)
static NSString *hc_ask;           // a window to be put up: a grant, "" all three
static NSString *hc_asking;        // the window that is up
static NSDictionary *hc_words;
static NSString *hc_installed;     // the shared app, once this run put it there

// MARK: - Who signed what

static NSString *hc_team(void) {
  static NSString *team;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    SecCodeRef code = NULL;
    SecStaticCodeRef file = NULL;
    CFDictionaryRef said = NULL;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &code) == errSecSuccess && SecCodeCopyStaticCode(code, kSecCSDefaultFlags, &file) == errSecSuccess &&
        SecCodeCopySigningInformation(file, kSecCSSigningInformation, &said) == errSecSuccess) {
      NSString *t = ((__bridge NSDictionary *)said)[(__bridge id)kSecCodeInfoTeamIdentifier];
      NSCharacterSet *odd = [NSCharacterSet characterSetWithCharactersInString:@"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].invertedSet;
      if ([t isKindOfClass:NSString.class] && t.length > 0 && [t rangeOfCharacterFromSet:odd].location == NSNotFound) team = [t copy];
    }
    if (said) CFRelease(said);
    if (file) CFRelease(file);
    if (code) CFRelease(code);
  });
  return team;
}

size_t sf_app_team(char *out, size_t cap) {
  const char *team = hc_team().UTF8String ?: "";
  size_t n = strlen(team);
  if (cap == 0) return 0;
  if (n >= cap) n = 0;
  memcpy(out, team, n);
  out[n] = 0;
  return n;
}

// What the Helper must be: named so, signed with a certificate Apple gave this app's own team. NULL where there is none.
static SecRequirementRef hc_required(void) {
  static SecRequirementRef required;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    NSString *team = hc_team();
    if (!team) return;
    NSString *said = [NSString stringWithFormat:@"anchor apple generic and certificate leaf[subject.OU] = \"%@\" and identifier \"%@\"", team, HC_ID];
    (void)SecRequirementCreateWithString((__bridge CFStringRef)said, kSecCSDefaultFlags, &required);
  });
  return required;
}

static BOOL hc_signed(NSString *app) {
  SecRequirementRef required = hc_required();
  SecStaticCodeRef file = NULL;
  if (!required || SecStaticCodeCreateWithPath((__bridge CFURLRef)[NSURL fileURLWithPath:app], kSecCSDefaultFlags, &file) != errSecSuccess) return NO;
  OSStatus st = SecStaticCodeCheckValidity(file, kSecCSStrictValidate | kSecCSCheckNestedCode | kSecCSCheckAllArchitectures, required);
  CFRelease(file);
  return st == errSecSuccess;
}

// Whether the process at the other end of `fd`, as it was when it began to listen there, is the Helper.
static BOOL hc_peer(int fd) {
  SecRequirementRef required = hc_required();
  audit_token_t token;
  socklen_t size = sizeof token;
  if (!required || getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) != 0 || size != sizeof token) return NO;
  NSDictionary *who = @{(__bridge id)kSecGuestAttributeAudit : [NSData dataWithBytes:&token length:sizeof token]};
  SecCodeRef code = NULL;
  if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)who, kSecCSDefaultFlags, &code) != errSecSuccess) return NO;
  OSStatus st = SecCodeCheckValidity(code, kSecCSDefaultFlags, required);
  CFRelease(code);
  return st == errSecSuccess;
}

int32_t sf_helper_used(void) {
  static int32_t used;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    // (the apps the Helper starts QCC for: Qcc.swift `apps`)
    NSArray *apps = @[ @"fail.still.desktop", @"fail.still.desktop.beta", @"build.monoid.desktop", @"build.monoid.desktop.beta" ];
    used = hc_team() != nil && [apps containsObject:NSBundle.mainBundle.bundleIdentifier ?: @""];
  });
  return used;
}

// MARK: - One request

// Its name, that of the copy this app carries: its product's (still.fail Helper, monoid Helper). Each product has a place
// of its own, so one is never taken for the other, whose identifier is the same: found and started by its path alone.
static NSString *hc_name(void) {
  static NSString *name;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    NSString *helpers = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"Contents/Helpers"];
    for (NSString *file in [NSFileManager.defaultManager contentsOfDirectoryAtPath:helpers error:nil])
      if ([file hasSuffix:@" Helper.app"]) name = [file.stringByDeletingPathExtension copy];
    if (!name) name = @"still.fail Helper";  // brand: an app that carries none (a checkout's build)
  });
  return name;
}

static NSString *hc_bundle(void) { return [hc_name() stringByAppendingString:@".app"]; }

static NSString *hc_directory(void) {
  return [[NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support"] stringByAppendingPathComponent:hc_name()];
}

static BOOL hc_send(int fd, const void *bytes, size_t n) {
  const uint8_t *at = bytes;
  while (n > 0) {
    ssize_t w = write(fd, at, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return NO;
    at += w;
    n -= (size_t)w;
  }
  return YES;
}

// One line, and no byte after it: what follows is read by whoever holds the connection. nil at its end.
static NSDictionary *hc_line(int fd) {
  NSMutableData *line = [NSMutableData data];
  for (;;) {
    char c;
    ssize_t n = read(fd, &c, 1);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0 || line.length > 1 << 20) return nil;
    if (c == '\n') break;
    [line appendBytes:&c length:1];
  }
  id said = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
  return [said isKindOfClass:NSDictionary.class] ? said : nil;
}

static void hc_waits(int fd, int seconds) {
  struct timeval limit = {seconds, 0};
  (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
  (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit);
}

// `request` sent to the Helper there: the connection and its first line (`*said`), or -1 (`*said` then its refusal, nil
// where it was not reached).
static int hc_dial(NSDictionary *request, NSDictionary **said) {
  NSString *path = [hc_directory() stringByAppendingPathComponent:@"helper.sock"];
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  const char *at = path.fileSystemRepresentation;
  if (strlen(at) >= sizeof address.sun_path) return -1;
  strlcpy(address.sun_path, at, sizeof address.sun_path);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
  int on = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on);
  hc_waits(fd, 10);
  if (connect(fd, (struct sockaddr *)&address, sizeof address) == 0 && hc_peer(fd)) {
    NSString *token = [NSString stringWithContentsOfFile:[hc_directory() stringByAppendingPathComponent:@"token"] encoding:NSUTF8StringEncoding error:nil];
    NSMutableDictionary *whole = [request mutableCopy];
    whole[@"token"] = [token stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet] ?: @"";
    NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:whole options:0 error:nil] mutableCopy];
    [line appendBytes:"\n" length:1];
    if (hc_send(fd, line.bytes, line.length)) {
      NSDictionary *first = hc_line(fd);
      if (said) *said = first;
      if (first && !first[@"error"]) return fd;
    }
  }
  close(fd);
  return -1;
}

static NSDictionary *hc_asked(NSDictionary *request) {
  NSDictionary *said = nil;
  int fd = hc_dial(request, &said);
  if (fd < 0) return nil;
  close(fd);
  return said;
}

// MARK: - In its place, and started

// This app's copy put in the shared place as it does it itself (Install.swift): the shared app, nil where it is not.
static NSString *hc_install(void) {
  NSString *own = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:[@"Contents/Helpers" stringByAppendingPathComponent:hc_bundle()]];
  if (!hc_signed(own)) return nil;
  NSTask *task = [[NSTask alloc] init];
  task.executableURL = [NSURL fileURLWithPath:[own stringByAppendingPathComponent:@"Contents/MacOS/stillfail-helper"]];
  task.arguments = @[ @"install" ];
  NSPipe *out = [NSPipe pipe];
  task.standardOutput = out;
  task.standardError = NSFileHandle.fileHandleWithNullDevice;
  task.standardInput = NSFileHandle.fileHandleWithNullDevice;
  if (![task launchAndReturnError:nil]) return nil;
  // timer: a deadline, so a copy that hangs (a disk gone) is a failure said
  dispatch_source_t late = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
  dispatch_source_set_timer(late, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC), DISPATCH_TIME_FOREVER, NSEC_PER_SEC);
  dispatch_source_set_event_handler(late, ^{ [task terminate]; });
  dispatch_resume(late);
  NSData *data = [out.fileHandleForReading readDataToEndOfFile];
  [task waitUntilExit];
  dispatch_source_cancel(late);
  id said = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  if (task.terminationStatus != 0 || ![said isKindOfClass:NSDictionary.class] || ![said[@"shared"] isEqual:@YES]) return nil;
  NSString *app = [hc_directory() stringByAppendingPathComponent:hc_bundle()];
  return [said[@"app"] isEqual:app] ? app : nil;
}

static BOOL hc_launch(NSString *app) {
  if (!hc_signed(app)) return NO;
  NSWorkspaceOpenConfiguration *how = [NSWorkspaceOpenConfiguration configuration];
  // (one of its own: a station from before the shared app may run a copy of the same name elsewhere. Two started here
  // end as one, by the lock beside it)
  how.createsNewApplicationInstance = YES;
  how.activates = NO;
  how.addsToRecentItems = NO;
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  __block BOOL opened = NO;
  [NSWorkspace.sharedWorkspace openApplicationAtURL:[NSURL fileURLWithPath:app] configuration:how completionHandler:^(NSRunningApplication *running, NSError *error) {
    opened = running != nil && error == nil;
    dispatch_semaphore_signal(done);
  }];
  return dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC)) == 0 && opened;
}

static int64_t hc_now_ms(void) { return (int64_t)(clock_gettime_nsec_np(CLOCK_MONOTONIC) / NSEC_PER_MSEC); }

// A `watch` of the Helper there, started where it does not answer: its connection, -1 where it does not come, -2 where it
// was never put there and `install` does not have it put.
static int hc_reach(BOOL install) {
  NSString *app = [hc_directory() stringByAppendingPathComponent:hc_bundle()];
  if (install) {
    if (!hc_installed) hc_installed = hc_install();
    if (!hc_installed) return -1;
  } else if (access(app.fileSystemRepresentation, F_OK) != 0) {
    return -2;
  }
  int fd = hc_dial(@{@"op" : @"watch"}, NULL);
  if (fd >= 0) return fd;
  // (one starting itself again answers in a moment as well: the lock leaves one of the two)
  if (!hc_launch(app)) {
    hc_installed = nil;
    return -1;
  }
  int64_t by = hc_now_ms() + HC_START_MS;
  while (hc_now_ms() < by) {
    fd = hc_dial(@{@"op" : @"watch"}, NULL);
    if (fd >= 0) return fd;
    // timer: a program starting says nothing until it listens; looked for until HC_START_MS
    usleep(150 * 1000);
  }
  hc_installed = nil;
  return -1;
}

// MARK: - What it said

static const char *const hc_names[3] = {"capture", "control", "microphone"};

// (with the lock) how the grants stand now, and what that is for QCC's start; whether the page has something new
static BOOL hc_say(const int state[3], int control_chosen, int standing) {
  BOOL changed = memcmp(state, hc_state, sizeof hc_state) != 0 || control_chosen != hc_control_chosen;
  memcpy(hc_state, state, sizeof hc_state);
  hc_control_chosen = control_chosen;
  hc_standing = standing;
  pthread_cond_broadcast(&hc_turned);
  return changed;
}

static void hc_post(void) { pion_skydive_post("permissions", "{}", 2); }

static BOOL hc_is_true_bool(id value) {
  return value != nil && CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID() &&
         CFBooleanGetValue((__bridge CFBooleanRef)value);
}

// Asked how its grants stand; NO where it did not answer.
static BOOL hc_look(void) {
  NSDictionary *said = hc_asked(@{@"op" : @"status"});
  if (!said) return NO;
  NSString *microphone = said[@"microphone"];
  int state[3] = {
      [said[@"capture"] isEqual:@YES] ? HC_GRANTED : HC_DEFAULT,
      [said[@"control"] isEqual:@YES] ? HC_GRANTED : HC_DEFAULT,
      [microphone isEqual:@"granted"] ? HC_GRANTED : [microphone isEqual:@"denied"] ? HC_DENIED : HC_DEFAULT,
  };
  int control_chosen = state[1] != HC_GRANTED && hc_is_true_bool(said[@"controlChosen"]) ? 1 : 0;
  int missing = 0;
  for (int i = 0; i < 3; i++) if (state[i] != HC_GRANTED) missing |= 1 << i;
  pthread_mutex_lock(&hc_lock);
  BOOL changed = hc_say(state, control_chosen, missing);
  // (its window is put up for nothing that is given already)
  if (hc_ask && missing == 0) hc_ask = nil;
  if (missing == 0) hc_asking = nil;
  pthread_mutex_unlock(&hc_lock);
  if (changed) hc_post();
  return YES;
}

static void hc_show(void) {
  pthread_mutex_lock(&hc_lock);
  NSString *grant = hc_ask;
  NSDictionary *words = hc_words ?: @{};
  hc_ask = nil;
  if (grant) hc_asking = grant;
  pthread_mutex_unlock(&hc_lock);
  if (!grant) return;
  NSArray *grants = grant.length ? @[ grant ] : @[ @"capture", @"control", @"microphone" ];
  if (hc_asked(@{@"op" : @"permissions.show", @"words" : words, @"grants" : grants})) return;
  pthread_mutex_lock(&hc_lock);
  // (it went away meanwhile: put up once it is back)
  if (!hc_ask) hc_ask = grant;
  hc_asking = nil;
  pthread_mutex_unlock(&hc_lock);
}

// The open watch heard until the Helper ends, or nothing is wanted of it any more.
static void hc_follow(int fd) {
  hc_waits(fd, 0);
  int64_t kept = hc_now_ms() + HC_KEPT_MS;
  for (;;) {
    if (!hc_look()) break;
    hc_show();
    pthread_mutex_lock(&hc_lock);
    BOOL held = hc_wanted > 0 || hc_ask || hc_asking;
    pthread_mutex_unlock(&hc_lock);
    if (held) kept = hc_now_ms() + HC_KEPT_MS;
    int64_t left = kept - hc_now_ms();
    if (left <= 0) return;
    struct pollfd both[2] = {{fd, POLLIN, 0}, {hc_wake[0], POLLIN, 0}};
    // timer: the watch let go of once nothing is wanted for HC_KEPT_MS
    int n = poll(both, 2, held ? -1 : (int)left);
    if (n < 0 && errno != EINTR) return;
    if (both[1].revents) {
      char drained[16];
      (void)read(hc_wake[0], drained, sizeof drained);
      pthread_mutex_lock(&hc_lock);
      hc_kick = 0;
      pthread_mutex_unlock(&hc_lock);
    }
    if (both[0].revents) {
      NSDictionary *event = hc_line(fd);
      if (!event) break;
      if ([event[@"event"] isEqual:@"grants"] && [event[@"asking"] isEqual:@NO]) {
        // (a person shut it: not put up again)
        pthread_mutex_lock(&hc_lock);
        hc_asking = nil;
        pthread_mutex_unlock(&hc_lock);
      }
    }
  }
  // It ended: started again where it is wanted, and its window with it where macOS's Quit & Reopen took it away.
  pthread_mutex_lock(&hc_lock);
  if (hc_asking && !hc_ask) hc_ask = hc_asking;
  hc_asking = nil;
  if (hc_wanted > 0 || hc_ask) hc_kick = 1;
  pthread_mutex_unlock(&hc_lock);
}

static void *hc_keeper(void *arg) {
  (void)arg;
  pthread_setname_np("Helper client");
  for (;;) {
    @autoreleasepool {
      pthread_mutex_lock(&hc_lock);
      while (!hc_kick) pthread_cond_wait(&hc_turned, &hc_lock);
      hc_kick = 0;
      BOOL install = hc_wanted > 0 || hc_ask;
      hc_looked_at = (int)(hc_now_ms() / 1000) + 1;
      pthread_mutex_unlock(&hc_lock);
      int fd = hc_reach(install);
      if (fd >= 0) {
        pthread_mutex_lock(&hc_lock);
        hc_connected = 1;
        pthread_mutex_unlock(&hc_lock);
        hc_follow(fd);
        close(fd);
        pthread_mutex_lock(&hc_lock);
        hc_connected = 0;
        pthread_mutex_unlock(&hc_lock);
        continue;
      }
      // Never put here: nothing is granted. Not come: what it said last stands, and QCC's start is told.
      int none[3] = {HC_DEFAULT, HC_DEFAULT, HC_DEFAULT};
      int chosen = 0;
      pthread_mutex_lock(&hc_lock);
      if (fd == -1) {
        memcpy(none, hc_state, sizeof none);
        chosen = hc_control_chosen;
      }
      BOOL changed = hc_say(none, chosen, fd == -1 ? HC_FAILED : HC_ALL);
      hc_ask = nil;
      pthread_mutex_unlock(&hc_lock);
      if (changed) hc_post();
    }
  }
  return NULL;
}

// (with the lock) the keeper told there is something to do, begun where it is not
static void hc_stir(void) {
  static int begun;
  hc_kick = 1;
  if (!begun) {
    if (pipe(hc_wake) != 0) return;
    for (int i = 0; i < 2; i++) {
      (void)fcntl(hc_wake[i], F_SETFD, FD_CLOEXEC);
      (void)fcntl(hc_wake[i], F_SETFL, O_NONBLOCK);
    }
    pthread_t thread;
    if (pthread_create(&thread, NULL, hc_keeper, NULL) != 0) return;
    (void)pthread_detach(thread);
    begun = 1;
  }
  pthread_cond_broadcast(&hc_turned);
  (void)write(hc_wake[1], "", 1);
}

// MARK: - The page

size_t sf_helper_grants(char *out, size_t cap) {
  static const char *const said[] = {"unknown", "default", "denied", "granted"};
  pthread_mutex_lock(&hc_lock);
  // Looked at again: at once while it is there, else at most every HC_KEPT_MS, so an app come to the front again and
  // again does not keep starting a Helper nobody uses.
  int now = (int)(hc_now_ms() / 1000) + 1;
  if (hc_connected || hc_looked_at == 0 || now - hc_looked_at > HC_KEPT_MS / 1000) hc_stir();
  int n = snprintf(out, cap,
                   "{\"grants\":[{\"grant\":\"%s\",\"state\":\"%s\"},{\"grant\":\"%s\",\"state\":\"%s\"%s},{\"grant\":\"%s\",\"state\":\"%s\"}]}",
                   hc_names[0], said[hc_state[0]], hc_names[1], said[hc_state[1]],
                   hc_state[1] != HC_GRANTED && hc_control_chosen ? ",\"controlChosen\":true" : "", hc_names[2], said[hc_state[2]]);
  pthread_mutex_unlock(&hc_lock);
  return n > 0 && (size_t)n < cap ? (size_t)n : 0;
}

void sf_helper_ask(const char *grant, size_t len) {
  NSString *name = @"";
  for (int i = 0; i < 3; i++) if (len == strlen(hc_names[i]) && memcmp(grant, hc_names[i], len) == 0) name = @(hc_names[i]);
  if (len > 0 && name.length == 0) return;
  pthread_mutex_lock(&hc_lock);
  hc_ask = name;
  hc_presses++;
  // (asked again where it did not come: QCC's start waits on this try's word)
  if (hc_standing == HC_FAILED) hc_standing = HC_NOT_YET;
  hc_stir();
  pthread_mutex_unlock(&hc_lock);
}

void sf_helper_words(const char *json, size_t len) {
  id said = json && len ? [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:json length:len] options:0 error:nil] : nil;
  if (![said isKindOfClass:NSDictionary.class]) return;
  pthread_mutex_lock(&hc_lock);
  hc_words = said;
  pthread_mutex_unlock(&hc_lock);
}

// MARK: - QCC's program (sfskydive_native's desktop.pion, on its worker thread)

// QCC's start begins to wait for the Helper (1), or no more (0).
void pion_qcc_want(int32_t on) {
  pthread_mutex_lock(&hc_lock);
  hc_wanted += on ? 1 : -1;
  if (on) {
    hc_standing = HC_NOT_YET;
    hc_stir();
  }
  pthread_mutex_unlock(&hc_lock);
}

static struct timespec hc_by(int32_t ms) {
  struct timespec by;
  clock_gettime(CLOCK_REALTIME, &by);
  by.tv_nsec += (long)ms * 1000000;
  by.tv_sec += by.tv_nsec / 1000000000;
  by.tv_nsec %= 1000000000;
  return by;
}

// How it stands once that is not `seen`, or as it is after `ms`: HC_FAILED, HC_NOT_YET, else the grants missing as bits.
int32_t pion_qcc_standing(int32_t seen, int32_t ms) {
  struct timespec by = hc_by(ms);
  pthread_mutex_lock(&hc_lock);
  // timer: `ms`, after which the worker looks whether QCC was let go of
  while (hc_standing == seen && pthread_cond_timedwait(&hc_turned, &hc_lock, &by) == 0) {}
  int32_t standing = hc_standing;
  pthread_mutex_unlock(&hc_lock);
  return standing;
}

// A person's presses so far, once that is not `seen`, or after `ms`.
int32_t pion_qcc_presses(int32_t seen, int32_t ms) {
  struct timespec by = hc_by(ms);
  pthread_mutex_lock(&hc_lock);
  // timer: `ms`, as above: a wait before QCC is asked for again, or whether it was let go of
  while (hc_presses == seen && pthread_cond_timedwait(&hc_turned, &hc_lock, &by) == 0) {}
  int32_t presses = hc_presses;
  pthread_mutex_unlock(&hc_lock);
  return presses;
}

static void hc_close(int *fd) {
  if (*fd >= 0) close(*fd);
  *fd = -1;
}

// QCC's program started by the Helper, of this app's own bundle, with pipes of this app's: `out` its input's near end, its
// output's, its errors', and the connection that keeps it (closed, the Helper ends it). 1 where it runs, else HC_AWAY
// (the Helper is starting again or went: asked again in a moment), or refused, which asking again does not change:
// HC_NOT_OURS (this app or the program in it is not whole as the team signed it), HC_NO_START (anything else).
int32_t pion_qcc_open(int32_t *out) {
  @autoreleasepool {
    int in[2] = {-1, -1}, said[2] = {-1, -1}, errors[2] = {-1, -1};
    int control = -1;
    NSDictionary *answer = nil;
    BOOL ok = pipe(in) == 0 && pipe(said) == 0 && pipe(errors) == 0;
    int *all[6] = {&in[0], &in[1], &said[0], &said[1], &errors[0], &errors[1]};
    for (int i = 0; i < 6; i++) if (*all[i] >= 0) (void)fcntl(*all[i], F_SETFD, FD_CLOEXEC);
    if (ok) control = hc_dial(@{@"op" : @"qcc.run"}, &answer);
    if (control >= 0) {
      int far[3] = {in[0], said[1], errors[1]};
      char byte = 0;
      struct iovec part = {&byte, 1};
      union { struct cmsghdr head; char room[CMSG_SPACE(sizeof far)]; } with = {0};
      struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = with.room, .msg_controllen = sizeof with.room};
      struct cmsghdr *head = CMSG_FIRSTHDR(&message);
      head->cmsg_level = SOL_SOCKET;
      head->cmsg_type = SCM_RIGHTS;
      head->cmsg_len = CMSG_LEN(sizeof far);
      memcpy(CMSG_DATA(head), far, sizeof far);
      ssize_t sent;
      do sent = sendmsg(control, &message, 0); while (sent < 0 && errno == EINTR);
      answer = sent == 1 ? hc_line(control) : nil;
      if (![answer[@"ok"] isEqual:@YES]) hc_close(&control);
    }
    hc_close(&in[0]);
    hc_close(&said[1]);
    hc_close(&errors[1]);
    if (control < 0) {
      hc_close(&in[1]);
      hc_close(&said[0]);
      hc_close(&errors[0]);
      if (answer[@"error"]) NSLog(@"%@: QCC not started: %@", hc_name(), answer[@"error"]);
      id code = answer[@"code"];
      if (!ok) return HC_NO_START;
      if (!answer || [code isEqual:@"restart"]) return HC_AWAY;
      return [code isEqual:@"caller"] || [code isEqual:@"program"] ? HC_NOT_OURS : HC_NO_START;
    }
    int near[3] = {in[1], said[0], errors[0]};
    for (int i = 0; i < 3; i++) (void)fcntl(near[i], F_SETFL, O_NONBLOCK);
    (void)fcntl(in[1], F_SETNOSIGPIPE, 1);
    memcpy(out, near, sizeof near);
    out[3] = control;
    return 1;
  }
}

// All of `bytes` written, or 0: the program is gone, or takes nothing for 5 s.
int32_t pion_qcc_write(int32_t fd, const uint8_t *bytes, int64_t len) {
  while (len > 0) {
    ssize_t n = write(fd, bytes, (size_t)len);
    if (n > 0) {
      bytes += n;
      len -= n;
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else if (n < 0 && errno == EAGAIN) {
      struct pollfd one = {fd, POLLOUT, 0};
      // timer: a deadline for a program that reads nothing
      if (poll(&one, 1, 5000) == 0) return 0;
    } else {
      return 0;
    }
  }
  return 1;
}

// Up to `cap` bytes: how many, 0 at the end, -1 for none within `ms`.
int32_t pion_qcc_read(int32_t fd, uint8_t *out, int32_t cap, int32_t ms) {
  for (;;) {
    ssize_t n = read(fd, out, (size_t)cap);
    if (n >= 0) return (int32_t)n;
    if (errno == EINTR) continue;
    if (errno != EAGAIN) return 0;
    struct pollfd one = {fd, POLLIN, 0};
    // timer: `ms`, after which the worker looks at what it is to write
    if (ms <= 0 || poll(&one, 1, ms) <= 0) return -1;
    ms = 0;
  }
}

void pion_qcc_close(int32_t fd) {
  if (fd >= 0) close(fd);
}

int32_t pion_qcc_by_helper(void) { return sf_helper_used(); }

#endif
