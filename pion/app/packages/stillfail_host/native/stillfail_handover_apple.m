// Going on in monoid with the account still.fail has, on macOS: the host's half of sfbase's handover.pion (its head
// comment says each call and event). still.fail listens on a socket in a directory of its own while its app keeps
// something for monoid (`handover.give`), and monoid asks there, a line each way (handover_local.h).
//
// Whose process is at the other end is asked of the system by the connection's audit token before a word is read or
// written, on both sides: the other product's app of this channel by its exact identifier, signed by a certificate Apple
// gave this app's own team. still.fail's Helper, its station and its other programs are signed by the team too and are
// none of it. Where the socket stands, and who may open it, is only the first door.
//
// The socket's file left behind by a still.fail that is not running says it kept something: monoid opens it again to
// look. The app says anew as it starts what is kept, which has the place back, or that nothing is, which clears it.
#include <TargetConditionals.h>
#if !TARGET_OS_IPHONE
#import <Cocoa/Cocoa.h>
#import <Security/Security.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include "handover_calls_utf8.h"
#include "handover_local.h"

extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

static NSString *ho_me(void);
static NSString *ho_requirement(NSString *identifier);
static NSString *ho_base(void);

// (stillfail_handover_mac_test.m has its own)
#ifndef SF_HANDOVER_TEST
#include "helper_client.h"

static NSString *ho_me(void) { return NSBundle.mainBundle.bundleIdentifier ?: @""; }

// What a program named `identifier` must be: nil where this build has no team (a checkout's own).
static NSString *ho_requirement(NSString *identifier) {
  char team[32];
  if (!sf_app_team(team, sizeof team)) return nil;
  return [NSString stringWithFormat:@"anchor apple generic and certificate leaf[subject.OU] = \"%s\" and identifier \"%@\"", team, identifier];
}

// The person's own directory for the while (0700, theirs alone, short enough for a socket's name).
static NSString *ho_base(void) {
  char dir[PATH_MAX];
  size_t n = confstr(_CS_DARWIN_USER_TEMP_DIR, dir, sizeof dir);
  return n > 0 && n <= sizeof dir ? @(dir) : nil;
}
#endif

// MARK: - Who

static NSString *ho_beside(void) {
  const char *id = sf_handover_beside(ho_me().UTF8String);
  return id ? @(id) : nil;
}

static BOOL ho_gives(void) { return sf_handover_gives(ho_me().UTF8String) != 0; }

// The other app's requirement: owned by this file once made, NULL where there is none.
static SecRequirementRef ho_required(void) {
  static SecRequirementRef required;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    NSString *beside = ho_beside();
    NSString *said = beside ? ho_requirement(beside) : nil;
    if (said) (void)SecRequirementCreateWithString((__bridge CFStringRef)said, kSecCSDefaultFlags, &required);
  });
  return required;
}

// Whether the process at the other end of `fd`, as it was when it connected or began to listen, is the other app; who
// it is by its process where it is.
static BOOL ho_peer(int fd, pid_t *pid) {
  SecRequirementRef required = ho_required();
  audit_token_t token;
  socklen_t size = sizeof token;
  if (!required || getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) != 0 || size != sizeof token) return NO;
  NSDictionary *who = @{(__bridge id)kSecGuestAttributeAudit : [NSData dataWithBytes:&token length:sizeof token]};
  SecCodeRef code = NULL;
  if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)who, kSecCSDefaultFlags, &code) != errSecSuccess) return NO;
  OSStatus st = SecCodeCheckValidity(code, kSecCSDefaultFlags, required);
  CFRelease(code);
  if (st != errSecSuccess) return NO;
  if (pid) *pid = (pid_t)token.val[5];
  return YES;
}

// MARK: - The line

static void ho_ready(int fd) {
  int one = 1;
  (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
  (void)fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
}

static int64_t ho_now(void) { return (int64_t)(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000000); }

static BOOL ho_wait(int fd, short what, int64_t until) {
  while (1) {
    int64_t left = until - ho_now();
    if (left <= 0) return NO;
    struct pollfd p = {fd, what, 0};
    int n = poll(&p, 1, (int)left);
    if (n > 0) return YES;
    if (n < 0 && errno != EINTR) return NO;
  }
}

static BOOL ho_write(int fd, NSDictionary *say) {
  NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:say options:0 error:nil] mutableCopy];
  if (!line || line.length >= SF_HANDOVER_MOST) return NO;
  [line appendBytes:"\n" length:1];
  const char *at = line.bytes;
  size_t left = line.length;
  int64_t until = ho_now() + SF_HANDOVER_SOON_MS;
  while (left > 0) {
    ssize_t n = write(fd, at, left);
    if (n > 0) {
      at += n;
      left -= (size_t)n;
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else if (!(n < 0 && errno == EAGAIN && ho_wait(fd, POLLOUT, until))) {
      return NO;
    }
  }
  return YES;
}

// The other's line as an object; nil where it ended, said something else, too much, or nothing for `ms`.
static NSDictionary *ho_read(int fd, int64_t ms) {
  NSMutableData *got = [NSMutableData data];
  int64_t until = ho_now() + ms;
  while (1) {
    char some[4096];
    ssize_t n = read(fd, some, sizeof some);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && errno == EAGAIN) {
      if (!ho_wait(fd, POLLIN, until)) return nil;
      continue;
    }
    if (n <= 0) return nil;
    const char *end = memchr(some, '\n', (size_t)n);
    [got appendBytes:some length:end ? (NSUInteger)(end - some) : (NSUInteger)n];
    if (got.length >= SF_HANDOVER_MOST) return nil;
    if (end) break;
  }
  id said = [NSJSONSerialization JSONObjectWithData:got options:0 error:nil];
  return [said isKindOfClass:NSDictionary.class] ? said : nil;
}

static NSString *ho_text(NSDictionary *o, NSString *key) {
  id v = o[key];
  return [v isKindOfClass:NSString.class] ? v : @"";
}

static NSDictionary *ho_parse(NSString *json) {
  id v = [NSJSONSerialization JSONObjectWithData:[json dataUsingEncoding:NSUTF8StringEncoding] ?: NSData.data options:0 error:nil];
  return [v isKindOfClass:NSDictionary.class] ? v : nil;
}

static void ho_say(NSDictionary *event) {
  NSData *d = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
  if (d) mb_post("handover", d.bytes, d.length, NULL, 0);
}

// MARK: - Where

// still.fail's socket, in a directory of its own nobody else can write to; nil where it cannot be.
static NSString *ho_socket(BOOL make) {
  NSString *base = ho_base(), *whose = ho_gives() ? ho_me() : ho_beside();
  if (!base || !whose) return nil;
  NSString *dir = [base stringByAppendingPathComponent:[whose stringByAppendingString:@".handover"]];
  if (make && mkdir(dir.fileSystemRepresentation, 0700) != 0 && errno != EEXIST) return nil;
  struct stat st;
  if (lstat(dir.fileSystemRepresentation, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 077)) return nil;
  NSString *at = [dir stringByAppendingPathComponent:@"s"];
  return strlen(at.fileSystemRepresentation) < sizeof(((struct sockaddr_un *)0)->sun_path) ? at : nil;
}

static struct sockaddr_un ho_address(NSString *at) {
  struct sockaddr_un a = {.sun_family = AF_UNIX};
  strlcpy(a.sun_path, at.fileSystemRepresentation, sizeof a.sun_path);
  return a;
}

// MARK: - still.fail

// (all of it touched on ho_queue alone)
static NSString *ho_kept;             // what the app gave
static dispatch_source_t ho_listening;
static NSMutableDictionary<NSString *, NSNumber *> *ho_asked; // the connections whose answer is waited for, by key

static dispatch_queue_t ho_queue(void) {
  static dispatch_queue_t q;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    q = dispatch_queue_create("handover", DISPATCH_QUEUE_SERIAL);
    ho_asked = [NSMutableDictionary dictionary];
  });
  return q;
}

static void ho_front(void) {
  dispatch_async(dispatch_get_main_queue(), ^{ [NSApp activateIgnoringOtherApps:YES]; });
}

static void ho_met(int fd) {
  NSDictionary *said = ho_peer(fd, NULL) ? ho_read(fd, SF_HANDOVER_SOON_MS) : nil;
  NSString *op = ho_text(said, @"op");
  if ([op isEqualToString:@"ask"] && ho_text(said, @"request").length) {
    NSString *key = NSUUID.UUID.UUIDString;
    dispatch_sync(ho_queue(), ^{ ho_asked[key] = @(fd); });
    // (nobody answered: the other end is let go of, and asks again)
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)SF_HANDOVER_ANSWER_MS * NSEC_PER_MSEC), ho_queue(), ^{
      if (ho_asked[key] == nil) return;
      [ho_asked removeObjectForKey:key];
      close(fd);
    });
    ho_front();
    ho_say(@{@"event" : @"request", @"key" : key, @"request" : ho_text(said, @"request")});
    return;
  }
  if ([op isEqualToString:@"intent"]) {
    __block NSString *kept = nil;
    dispatch_sync(ho_queue(), ^{ kept = ho_kept; });
    (void)ho_write(fd, @{@"give" : kept ?: @""});
  } else if ([op isEqualToString:@"done"] && ho_text(said, @"id").length) {
    ho_say(@{@"event" : @"done", @"id" : ho_text(said, @"id")});
    (void)ho_write(fd, @{});
  }
  close(fd);
}

static void ho_listen(void) {
  if (ho_listening) return;
  NSString *at = ho_socket(YES);
  int fd = at ? socket(AF_UNIX, SOCK_STREAM, 0) : -1;
  if (fd < 0) return;
  ho_ready(fd);
  struct sockaddr_un a = ho_address(at);
  (void)unlink(a.sun_path);
  if (bind(fd, (struct sockaddr *)&a, sizeof a) != 0 || chmod(a.sun_path, 0600) != 0 || listen(fd, 8) != 0) {
    close(fd);
    return;
  }
  ho_listening = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)fd, 0, ho_queue());
  dispatch_source_set_event_handler(ho_listening, ^{
    int c = accept(fd, NULL, NULL);
    if (c < 0) return;
    ho_ready(c);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ ho_met(c); });
  });
  dispatch_source_set_cancel_handler(ho_listening, ^{ close(fd); });
  dispatch_resume(ho_listening);
}

static void ho_give(NSString *text) {
  ho_kept = [text copy];
  if (text.length) {
    ho_listen();
    return;
  }
  if (ho_listening) dispatch_source_cancel(ho_listening);
  ho_listening = nil;
  NSString *at = ho_socket(NO);
  if (at) (void)unlink(at.fileSystemRepresentation);
}

static void ho_yield(pid_t to) {
  if (@available(macOS 14.0, *)) {
    NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:to];
    if (app) [NSApp yieldActivationToApplication:app];
  }
}

static void ho_answer(NSDictionary *said) {
  NSString *key = ho_text(said, @"key");
  NSNumber *of = ho_asked[key];
  if (of == nil) return;
  [ho_asked removeObjectForKey:key];
  int fd = of.intValue;
  NSDictionary *say = said[@"answer"] ? @{@"answer" : ho_text(said, @"answer")} : @{@"error" : ho_text(said, @"error")};
  pid_t pid = 0;
  BOOL known = ho_peer(fd, &pid);
  dispatch_async(dispatch_get_main_queue(), ^{
    // (monoid comes forward as it hears: this app lets it)
    if (known) ho_yield(pid);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      if (known) (void)ho_write(fd, say);
      close(fd);
    });
  });
}

// MARK: - monoid

// still.fail opened, in front or not: where it is had and is still.fail's, whichever copy the system names.
static BOOL ho_open(BOOL front) {
  NSString *beside = ho_beside();
  NSURL *at = beside ? [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:beside] : nil;
  SecStaticCodeRef file = NULL;
  if (!at || SecStaticCodeCreateWithPath((__bridge CFURLRef)at, kSecCSDefaultFlags, &file) != errSecSuccess) return NO;
  OSStatus st = SecStaticCodeCheckValidity(file, kSecCSDefaultFlags, ho_required());
  CFRelease(file);
  if (st != errSecSuccess) return NO;
  NSWorkspaceOpenConfiguration *how = [NSWorkspaceOpenConfiguration configuration];
  how.activates = front;
  how.addsToRecentItems = NO;
  [NSWorkspace.sharedWorkspace openApplicationAtURL:at configuration:how completionHandler:nil];
  return YES;
}

static int ho_connect(void) {
  NSString *at = ho_socket(NO);
  int fd = at ? socket(AF_UNIX, SOCK_STREAM, 0) : -1;
  if (fd < 0) return -1;
  struct sockaddr_un a = ho_address(at);
  if (connect(fd, (struct sockaddr *)&a, sizeof a) != 0) {
    close(fd);
    return -1;
  }
  ho_ready(fd);
  return fd;
}

// `say` said to still.fail and its answer; nil where it is not there or is not still.fail's. `front`: brought forward,
// its person is to be asked.
static NSDictionary *ho_exchange(NSDictionary *say, BOOL front) {
  if (!ho_required()) return nil;
  NSString *at = ho_socket(NO);
  BOOL left = at && access(at.fileSystemRepresentation, F_OK) == 0;
  int fd = ho_connect();
  if (front || (fd < 0 && left)) {
    if (!ho_open(front) && fd < 0) return nil;
    int64_t until = ho_now() + SF_HANDOVER_OPEN_MS;
    while (fd < 0 && ho_now() < until) {
      usleep(100000);
      fd = ho_connect();
    }
  }
  if (fd < 0) return nil;
  NSDictionary *said = nil;
  if (ho_peer(fd, NULL) && ho_write(fd, say)) said = ho_read(fd, front ? SF_HANDOVER_ANSWER_MS : SF_HANDOVER_SOON_MS);
  close(fd);
  return said;
}

static void ho_take(void) {
  NSString *intent = ho_text(ho_parse(ho_text(ho_exchange(@{@"op" : @"intent"}, NO), @"give")), @"intent");
  if (intent.length) ho_say(@{@"event" : @"intent", @"intent" : intent});
}

static void ho_ask(NSString *request) {
  NSDictionary *said = ho_exchange(@{@"op" : @"ask", @"request" : request}, YES);
  ho_front();
  NSString *answer = ho_text(said, @"answer"), *why = ho_text(said, @"error");
  if (answer.length) ho_say(@{@"event" : @"answer", @"answer" : answer});
  else ho_say(@{@"event" : @"failed", @"why" : why.length ? why : @"handover_no_answer"});
}

// MARK: - The app's calls

int sf_handover_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  if (!sf_handover_name(name, name_len)) return 0;
  if (sf_speech_name_is(name, name_len, "handover.can") && ho_required()) reply(reply_ctx, "1", 1);
  return 1;
}

int sf_handover_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (!sf_handover_name(name, name_len)) return 0;
  if (!ho_required()) return 1;
  NSString *text = (arg ? [[NSString alloc] initWithBytes:arg length:arg_len encoding:NSUTF8StringEncoding] : nil) ?: @"";
  if (ho_gives()) {
    if (sf_speech_name_is(name, name_len, "handover.give")) dispatch_async(ho_queue(), ^{ ho_give(text); });
    else if (sf_speech_name_is(name, name_len, "handover.answer")) dispatch_async(ho_queue(), ^{ ho_answer(ho_parse(text)); });
    return 1;
  }
  dispatch_queue_t away = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
  if (sf_speech_name_is(name, name_len, "handover.take")) {
    dispatch_async(away, ^{ ho_take(); });
  } else if (sf_speech_name_is(name, name_len, "handover.ask")) {
    NSString *request = ho_text(ho_parse(text), @"request");
    if (request.length) dispatch_async(away, ^{ ho_ask(request); });
  } else if (sf_speech_name_is(name, name_len, "handover.done")) {
    NSString *id_ = ho_text(ho_parse(text), @"id");
    if (id_.length) dispatch_async(away, ^{ (void)ho_exchange(@{@"op" : @"done", @"id" : id_}, NO); });
  }
  return 1;
}
#endif
