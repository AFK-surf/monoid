// AirDrop on macOS for pure-Pion `stillfail_host`: this Mac shown to nearby iPhones, iPads and Macs as one to AirDrop
// files to (在 AirDrop 中显示), and files of this Mac sent to one of them. Both are the bundled `opendropkit`'s
// (AFK-surf/OpenDropKit, `Contents/Resources/opendropkit`, pinned by `pion/app/macos/opendropkit-release.json` and
// put in by `pion/app/scripts/mac-app.sh`), run as a child in its anonymous mode (Bonjour as anyone may, no private
// AirDrop entitlement), each run's NDJSON read from its stdout and its answers written to its stdin:
//   receive --name <name> --model Monoid --directory <inbox> --identity-directory <identity> --port 0 --json
//           --require-approval --exit-on-stdin-close --max-connections 4
//     says listening, approval_requested {requestId, senderName, files [{name, isDirectory, size}], links},
//     transfer_progress {requestId, phase, transferredBytes, totalBytes}, transfer_saved {requestId, paths, complete},
//     transfer_failed / transfer_warning {requestId, message}, error {message}; is told
//     {"type":"approval_response","requestId":…,"accept":…} a line each.
//   find --seconds 5 --query-timeout 3 --max-peers 64 --json --exit-on-stdin-close: peer {id, name, model, error},
//     scan_completed {truncated, count}.
//   send --name <name> --to <peer> --file <path>… --json --exit-on-stdin-close: transfer_progress (direction send),
//     send_completed {peerId}, operation_failed {message}.
// A child that goes away by itself is started again later (airdrop_receive.h's sf_airdrop_again_ms); closing its
// stdin ends it, so it never outlives the app.
//
// The app's own native calls (`station_calls_utf8.h`): `airdrop` what it is now, as JSON ("" where this Mac has none:
// no `opendropkit` in the app), `airdrop_act` something done to it, as JSON {act, …}: `set {on}`, `name {name}`,
// `answer {id, accept}`, `words {words}` (the app's words for what this file shows itself), `send_pick`, `send_bytes
// {name, data}` (base64), `send_find`, `send_to {peer}`, `send_cancel`. What changes is said on "native:airdrop"
// ({}: read `airdrop` again); what was received, once accepted and saved, a file at a time on "native:airdrop.file"
// ({id, name, size, index, count} and its bytes), then "native:airdrop.done" ({id, sender, count, links, kept,
// failed}): what came in, taken only from inside the inbox (sf_airdrop_saved_in), each let go of once handed over;
// a folder, or a file too big to hand over, moved to Downloads instead (`kept`).
//
// Asked while the app is not in front, a panel of its own at the top of the screen (under the notch where there is
// one) asks too, 拒绝 / 接收, and says what came (its QuickLook thumbnail, 预览 in QuickLook, 打开 the app): either
// answer is the one, the other let go of.
#include <TargetConditionals.h>
#if !TARGET_OS_IPHONE
#import <Cocoa/Cocoa.h>
#import <Quartz/Quartz.h>
#import <QuickLookThumbnailing/QuickLookThumbnailing.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include <fcntl.h>
#include <unistd.h>
#include "post_api.h"
#include "airdrop_receive.h"

// (what is handed over in memory: a file past either is kept in Downloads)
#define SF_AIRDROP_FILE_MOST (512LL * 1024 * 1024)
#define SF_AIRDROP_ALL_MOST (1024LL * 1024 * 1024)

// ---- what it is now (all of it read and written on the main thread) ----

static NSString *ad_state = @"off";   // off, starting, on, failed
static NSString *ad_error = nil;      // what went wrong last, as the child said it
static NSMutableArray<NSDictionary *> *ad_asks = nil;           // approval_requested, not answered yet
static NSMutableDictionary<NSString *, NSDictionary *> *ad_accepted = nil;  // answered yes: its ask, by id
static NSMutableDictionary<NSString *, NSDictionary *> *ad_coming = nil;    // transfer_progress, by id
static NSDictionary *ad_words = nil;  // the app's words (`words`)
static unsigned ad_fails = 0;         // the receiver's stops by itself in a row
static NSTask *ad_rx = nil;           // the receiver
static int ad_rx_in = -1;             // its stdin
static BOOL ad_rx_stopping = NO;
static unsigned ad_rx_run = 0;        // which run of it is the one now (a run's late events let go of)
static sf_airdrop_lines ad_rx_lines;

// sending: idle, finding, found, sending, sent, failed
static NSString *ad_send_state = @"idle";
static NSArray<NSString *> *ad_send_files = nil;  // staged, in the outbox
static NSString *ad_send_dir = nil;
static NSMutableArray<NSDictionary *> *ad_peers = nil;
static NSString *ad_send_to = nil;
static NSString *ad_send_error = nil;
static double ad_send_done = 0, ad_send_total = 0;
static NSTask *ad_tx = nil;
static int ad_tx_in = -1;
static unsigned ad_tx_run = 0;
static sf_airdrop_lines ad_tx_lines;

static void ad_changed(void) { mb_post("native:airdrop", "{}", 2, NULL, 0); }

static NSString *ad_str(id v) { return [v isKindOfClass:NSString.class] ? v : nil; }
static double ad_num(id v) { return [v isKindOfClass:NSNumber.class] ? [v doubleValue] : -1; }

static NSString *ad_word(NSString *key, NSString *otherwise) {
  NSString *w = ad_str(ad_words[key]);
  return w.length ? w : otherwise;
}
static NSString *ad_fill(NSString *s, NSDictionary<NSString *, NSString *> *args) {
  NSMutableString *m = [s mutableCopy];
  for (NSString *k in args) [m replaceOccurrencesOfString:[NSString stringWithFormat:@"{%@}", k] withString:args[k] options:0 range:NSMakeRange(0, m.length)];
  return m;
}

// ---- where things are ----

static NSString *ad_app_id(void) { return NSBundle.mainBundle.bundleIdentifier ?: @"fail.still.mbui"; }
// (STILLFAIL_AIRDROP_DIR: all of it in another folder, a test's)
static NSString *ad_dir(NSSearchPathDirectory where, NSString *leaf) {
  const char *env = getenv("STILLFAIL_AIRDROP_DIR");
  NSString *base = NSSearchPathForDirectoriesInDomains(where, NSUserDomainMask, YES).firstObject ?: NSTemporaryDirectory();
  NSString *d = env && *env ? [@(env) stringByAppendingPathComponent:leaf]
                            : [[[base stringByAppendingPathComponent:ad_app_id()] stringByAppendingPathComponent:@"AirDrop"] stringByAppendingPathComponent:leaf];
  [NSFileManager.defaultManager createDirectoryAtPath:d withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions : @0700} error:nil];
  return d;
}
static NSString *ad_inbox(void) { return ad_dir(NSCachesDirectory, @"inbox"); }
static NSString *ad_identity(void) { return ad_dir(NSApplicationSupportDirectory, @"identity"); }

// `opendropkit` in the app (STILLFAIL_OPENDROPKIT: another, for a run from a build's tree); nil where there is none.
static NSString *ad_tool(void) {
  const char *env = getenv("STILLFAIL_OPENDROPKIT");
  NSString *p = env && *env ? @(env) : [NSBundle.mainBundle pathForResource:@"opendropkit" ofType:nil];
  return p && [NSFileManager.defaultManager isExecutableFileAtPath:p] ? p : nil;
}

// ---- what is kept of it (this Mac's alone: NSUserDefaults) ----

static NSString *const ad_on_key = @"StillfailAirDropShown";
static NSString *const ad_name_key = @"StillfailAirDropName";
static BOOL ad_on(void) { return [NSUserDefaults.standardUserDefaults boolForKey:ad_on_key]; }
static NSString *ad_default_name(void) {
  NSString *n = NSHost.currentHost.localizedName;
  return n.length ? n : @"Mac";
}
static NSString *ad_name(void) {
  NSString *n = ad_str([NSUserDefaults.standardUserDefaults objectForKey:ad_name_key]);
  char out[SF_AIRDROP_NAME_MOST + 1];
  if (n.length && sf_airdrop_name(n.UTF8String, out) > 0) return @(out);
  sf_airdrop_name(ad_default_name().UTF8String, out);
  return out[0] ? @(out) : @"Mac";
}

// ---- a child's lines ----

typedef void (*ad_heard_fn)(NSDictionary *event);
typedef struct {
  ad_heard_fn heard;
} ad_reader;
static void ad_line(void *ctx, const char *s, size_t len) {
  ad_reader *r = ctx;
  NSData *d = [NSData dataWithBytes:s length:len];
  id v = [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
  if ([v isKindOfClass:NSDictionary.class]) r->heard(v);
}

static void ad_write_line(int fd, const char *s, size_t n) {
  while (fd >= 0 && n > 0) {
    ssize_t w = write(fd, s, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return;
    s += w;
    n -= (size_t)w;
  }
}

// `tool args`, its stdout's events handed to `heard` on the main thread while it is run `run` of `*now`, its end to
// `ended` (its status) there; its stdin's descriptor in `*in`. nil where it could not be started (`*failed` why).
static NSTask *ad_start(NSArray<NSString *> *args, NSString *cwd, sf_airdrop_lines *lines, unsigned *now, ad_heard_fn heard,
                        void (^ended)(unsigned run, int status), int *in, NSString **failed) {
  NSTask *t = [NSTask new];
  t.executableURL = [NSURL fileURLWithPath:ad_tool()];
  t.arguments = args;
  if (cwd) t.currentDirectoryURL = [NSURL fileURLWithPath:cwd];
  NSPipe *pin = [NSPipe pipe], *pout = [NSPipe pipe];
  t.standardInput = pin;
  t.standardOutput = pout;
  t.standardError = [NSFileHandle fileHandleWithNullDevice];
  unsigned run = ++*now;
  sf_airdrop_lines_free(lines);
  static ad_reader readers[2];
  ad_reader *r = &readers[lines == &ad_rx_lines ? 0 : 1];
  r->heard = heard;
  pout.fileHandleForReading.readabilityHandler = ^(NSFileHandle *h) {
    NSData *d = h.availableData;
    if (d.length == 0) {
      h.readabilityHandler = nil;
      return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      if (*now == run) sf_airdrop_lines_feed(lines, d.bytes, d.length, ad_line, r);
    });
  };
  t.terminationHandler = ^(NSTask *done) {
    int status = done.terminationStatus;
    dispatch_async(dispatch_get_main_queue(), ^{ ended(run, status); });
  };
  NSError *err = nil;
  if (![t launchAndReturnError:&err]) {
    *failed = err.localizedDescription ?: @"launch";
    pout.fileHandleForReading.readabilityHandler = nil;
    return nil;
  }
  *in = dup(pin.fileHandleForWriting.fileDescriptor);
  // (a child gone: its stdin written to says so, never a SIGPIPE the app dies of)
  if (*in >= 0) fcntl(*in, F_SETNOSIGPIPE, 1);
  [pin.fileHandleForWriting closeFile];
  return t;
}

// ---- receiving ----

static void ad_panel_update(void);
static void ad_panel_received(NSString *sender, NSArray<NSString *> *paths, NSUInteger count);
static void ad_rx_heard(NSDictionary *e);
static void ad_rx_start(void);

static NSDictionary *ad_ask_of(NSString *id_) {
  for (NSDictionary *a in ad_asks) if ([a[@"id"] isEqualToString:id_]) return a;
  return nil;
}

// Its answer to request `id` (the app's, or the panel's): written once, the other one let go of.
static void ad_answer(NSString *id_, BOOL accept) {
  NSDictionary *ask = ad_ask_of(id_);
  if (!ask) return;
  char line[256];
  size_t n = sf_airdrop_answer_line(line, sizeof line, id_.UTF8String, accept);
  if (n == 0) return;
  ad_write_line(ad_rx_in, line, n);
  [ad_asks removeObject:ask];
  if (accept) {
    ad_accepted[id_] = ask;
    NSArray *files = ask[@"files"];
    NSArray *links = ask[@"links"];
    // (links alone: nothing to save, what they are handed over now)
    if (files.count == 0 && links.count > 0) {
      [ad_accepted removeObjectForKey:id_];
      NSDictionary *done = @{@"id" : id_, @"sender" : ask[@"sender"] ?: @"", @"count" : @0, @"links" : links, @"kept" : @[], @"failed" : @[]};
      NSData *j = [NSJSONSerialization dataWithJSONObject:done options:0 error:nil];
      mb_post("native:airdrop.done", j.bytes, j.length, NULL, 0);
    }
  }
  ad_panel_update();
  ad_changed();
}

// Where in Downloads `name` goes, a name of its own there.
static NSString *ad_downloads_for(NSString *name) {
  NSString *dl = NSSearchPathForDirectoriesInDomains(NSDownloadsDirectory, NSUserDomainMask, YES).firstObject ?: NSHomeDirectory();
  NSString *base = name.stringByDeletingPathExtension, *ext = name.pathExtension;
  NSString *p = [dl stringByAppendingPathComponent:name];
  for (int i = 2; [NSFileManager.defaultManager fileExistsAtPath:p] && i < 1000; i++) {
    NSString *n = [NSString stringWithFormat:@"%@ %d", base, i];
    p = [dl stringByAppendingPathComponent:ext.length ? [n stringByAppendingPathExtension:ext] : n];
  }
  return p;
}

// What `transfer_saved` says came of request `id_`: each saved file inside the inbox handed to the app, its bytes
// beside it (then let go of), a folder or what is too big moved to Downloads, what is outside the inbox refused.
static void ad_saved(NSString *id_, NSArray *paths, BOOL complete) {
  NSDictionary *ask = ad_accepted[id_];
  [ad_accepted removeObjectForKey:id_];
  [ad_coming removeObjectForKey:id_];
  char root[PATH_MAX];
  if (!realpath(ad_inbox().fileSystemRepresentation, root)) root[0] = 0;
  NSMutableArray<NSString *> *files = [NSMutableArray array], *kept = [NSMutableArray array], *failed = [NSMutableArray array];
  long long all = 0;
  for (id p in paths) {
    NSString *path = ad_str(p);
    if (!path.length) continue;
    // (a path said from its folder, the inbox it was started in)
    if (!path.isAbsolutePath) path = [ad_inbox() stringByAppendingPathComponent:path];
    char real[PATH_MAX];
    int kind = root[0] ? sf_airdrop_saved_in(root, path.fileSystemRepresentation, real) : 0;
    NSString *at = kind ? @(real) : nil;
    if (kind == 1) {
      long long size = [[NSFileManager.defaultManager attributesOfItemAtPath:at error:nil] fileSize];
      if (size <= SF_AIRDROP_FILE_MOST && all + size <= SF_AIRDROP_ALL_MOST) {
        all += size;
        [files addObject:at];
        continue;
      }
    }
    if (kind) {
      NSString *to = ad_downloads_for(at.lastPathComponent);
      if ([NSFileManager.defaultManager moveItemAtPath:at toPath:to error:nil]) [kept addObject:to.lastPathComponent];
      else [failed addObject:at.lastPathComponent];
    } else {
      [failed addObject:path.lastPathComponent];
    }
  }
  if (!complete) [failed addObject:@"…"];
  NSUInteger i = 0;
  for (NSString *at in files) {
    NSData *bytes = [NSData dataWithContentsOfFile:at options:NSDataReadingMappedIfSafe error:nil];
    if (!bytes) {
      [failed addObject:at.lastPathComponent];
      continue;
    }
    NSDictionary *meta = @{@"id" : id_, @"name" : at.lastPathComponent, @"size" : @(bytes.length), @"index" : @(i++), @"count" : @(files.count)};
    NSData *j = [NSJSONSerialization dataWithJSONObject:meta options:0 error:nil];
    mb_post("native:airdrop.file", j.bytes, j.length, bytes.bytes, bytes.length);
  }
  NSString *sender = ad_str(ask[@"sender"]) ?: @"";
  NSDictionary *done = @{@"id" : id_, @"sender" : sender, @"count" : @(i), @"links" : ask[@"links"] ?: @[], @"kept" : kept, @"failed" : failed};
  NSData *j = [NSJSONSerialization dataWithJSONObject:done options:0 error:nil];
  mb_post("native:airdrop.done", j.bytes, j.length, NULL, 0);
  // (what came said in the panel while the app is not in front, its files kept until it goes: 预览 shows them)
  ad_panel_received(sender, files, i + kept.count);
  ad_changed();
}

static void ad_rx_heard(NSDictionary *e) {
  NSString *type = ad_str(e[@"type"]);
  NSString *rid = ad_str(e[@"requestId"]);
  if ([type isEqualToString:@"listening"]) {
    ad_state = @"on";
    ad_error = nil;
    ad_fails = 0;
  } else if ([type isEqualToString:@"approval_requested"] && sf_airdrop_id_ok(rid.UTF8String) && !ad_ask_of(rid)) {
    NSMutableArray *files = [NSMutableArray array];
    for (id f in [e[@"files"] isKindOfClass:NSArray.class] ? e[@"files"] : @[]) {
      if (![f isKindOfClass:NSDictionary.class] || !ad_str(f[@"name"])) continue;
      [files addObject:@{@"name" : [f[@"name"] lastPathComponent], @"size" : @(MAX(ad_num(f[@"size"]), -1)), @"dir" : @([f[@"isDirectory"] boolValue])}];
    }
    NSMutableArray *links = [NSMutableArray array];
    for (id l in [e[@"links"] isKindOfClass:NSArray.class] ? e[@"links"] : @[]) {
      NSURL *u = ad_str(l) ? [NSURL URLWithString:l] : nil;
      if ([u.scheme isEqualToString:@"https"] || [u.scheme isEqualToString:@"http"]) [links addObject:l];
    }
    [ad_asks addObject:@{@"id" : rid, @"sender" : ad_str(e[@"senderName"]) ?: @"", @"files" : files, @"links" : links}];
#ifndef SF_AIRDROP_TEST
    [NSApp requestUserAttention:NSInformationalRequest];
#endif
    ad_panel_update();
  } else if ([type isEqualToString:@"transfer_progress"] && rid && ad_accepted[rid]) {
    double done = ad_num(e[@"transferredBytes"]), total = ad_num(e[@"totalBytes"]);
    ad_coming[rid] = @{@"id" : rid, @"sender" : ad_accepted[rid][@"sender"] ?: @"", @"done" : @(MAX(done, 0)), @"total" : @(total), @"phase" : ad_str(e[@"phase"]) ?: @""};
  } else if ([type isEqualToString:@"transfer_saved"] && rid) {
    ad_saved(rid, [e[@"paths"] isKindOfClass:NSArray.class] ? e[@"paths"] : @[], [e[@"complete"] boolValue]);
    return;
  } else if ([type isEqualToString:@"transfer_failed"] && rid) {
    NSDictionary *ask = ad_accepted[rid] ?: ad_ask_of(rid);
    if (ask) {
      NSDictionary *done = @{@"id" : rid, @"sender" : ask[@"sender"] ?: @"", @"count" : @0, @"links" : @[], @"kept" : @[], @"failed" : @[], @"error" : ad_str(e[@"message"]) ?: @""};
      NSData *j = [NSJSONSerialization dataWithJSONObject:done options:0 error:nil];
      mb_post("native:airdrop.done", j.bytes, j.length, NULL, 0);
    }
    [ad_accepted removeObjectForKey:rid];
    [ad_coming removeObjectForKey:rid];
    if (ad_ask_of(rid)) [ad_asks removeObject:ad_ask_of(rid)];
    ad_panel_update();
  } else if ([type isEqualToString:@"error"]) {
    ad_error = ad_str(e[@"message"]) ?: @"error";
  } else {
    return;
  }
  ad_changed();
}

static void ad_rx_ended(unsigned run, int status) {
  if (run != ad_rx_run) return;
  ad_rx = nil;
  if (ad_rx_in >= 0) close(ad_rx_in);
  ad_rx_in = -1;
  // (what it asked, never to be answered now)
  [ad_asks removeAllObjects];
  [ad_accepted removeAllObjects];
  [ad_coming removeAllObjects];
  ad_panel_update();
  if (ad_rx_stopping || !ad_on()) {
    ad_rx_stopping = NO;
    ad_state = @"off";
    // (stopped to be started again: under another name)
    if (ad_on()) ad_rx_start();
    ad_changed();
    return;
  }
  // stopped by itself: failed, started again later, each time later
  ad_fails++;
  ad_state = @"failed";
  if (!ad_error) ad_error = [NSString stringWithFormat:@"exit %d", status];
  ad_changed();
  unsigned again = ad_rx_run;
  // timer: a failure's retry, with backoff (sf_airdrop_again_ms)
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)sf_airdrop_again_ms(ad_fails) * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    if (ad_rx == nil && ad_rx_run == again && ad_on()) ad_rx_start();
  });
}

static void ad_rx_start(void) {
  if (ad_rx || !ad_tool() || !ad_on()) return;
  NSString *inbox = ad_inbox();
  // (what a run before left: never handed over now)
  for (NSString *n in [NSFileManager.defaultManager contentsOfDirectoryAtPath:inbox error:nil])
    [NSFileManager.defaultManager removeItemAtPath:[inbox stringByAppendingPathComponent:n] error:nil];
  ad_state = @"starting";
  NSString *failed = nil;
  NSArray *args = @[
    @"receive", @"--name", ad_name(), @"--model", @"Monoid", @"--directory", inbox, @"--identity-directory", ad_identity(), @"--port",
    @"0", @"--json", @"--require-approval", @"--exit-on-stdin-close", @"--max-connections", @"4"
  ];
  ad_rx = ad_start(args, inbox, &ad_rx_lines, &ad_rx_run, ad_rx_heard, ^(unsigned run, int status) { ad_rx_ended(run, status); }, &ad_rx_in, &failed);
  if (!ad_rx) {
    ad_state = @"failed";
    ad_error = failed;
  }
  ad_changed();
}

static void ad_rx_stop(void) {
  if (!ad_rx) return;
  ad_rx_stopping = YES;
  // (its stdin closed: --exit-on-stdin-close; whatever is left of it ended a moment later)
  if (ad_rx_in >= 0) close(ad_rx_in);
  ad_rx_in = -1;
  NSTask *t = ad_rx;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    if (t.isRunning) [t terminate];
  });
}

// ---- sending ----

static void ad_tx_heard(NSDictionary *e);

static void ad_tx_stop(void) {
  ad_tx_run++;
  if (ad_tx_in >= 0) close(ad_tx_in);
  ad_tx_in = -1;
  if (ad_tx.isRunning) [ad_tx terminate];
  ad_tx = nil;
}

static void ad_tx_ended(unsigned run, int status) {
  if (run != ad_tx_run) return;
  ad_tx = nil;
  if (ad_tx_in >= 0) close(ad_tx_in);
  ad_tx_in = -1;
  if ([ad_send_state isEqualToString:@"finding"]) {
    ad_send_state = @"found";
  } else if ([ad_send_state isEqualToString:@"sending"]) {
    ad_send_state = @"failed";
    if (!ad_send_error) ad_send_error = [NSString stringWithFormat:@"exit %d", status];
  }
  ad_changed();
}

static void ad_tx_run_tool(NSArray<NSString *> *args, NSString *state) {
  ad_tx_stop();
  NSString *failed = nil;
  ad_send_state = state;
  ad_send_error = nil;
  ad_tx = ad_start(args, ad_send_dir, &ad_tx_lines, &ad_tx_run, ad_tx_heard, ^(unsigned run, int status) { ad_tx_ended(run, status); }, &ad_tx_in, &failed);
  if (!ad_tx) {
    ad_send_state = @"failed";
    ad_send_error = failed;
  }
  ad_changed();
}

static void ad_find(void) {
  if (!ad_tool() || ad_send_files.count == 0) return;
  [ad_peers removeAllObjects];
  ad_send_to = nil;
  ad_tx_run_tool(@[ @"find", @"--seconds", @"5", @"--query-timeout", @"3", @"--max-peers", @"64", @"--json", @"--exit-on-stdin-close" ], @"finding");
}

static void ad_tx_heard(NSDictionary *e) {
  NSString *type = ad_str(e[@"type"]);
  if ([type isEqualToString:@"peer"]) {
    NSString *pid = ad_str(e[@"id"]);
    if (!pid.length || e[@"error"]) return;
    for (NSDictionary *p in ad_peers) if ([p[@"id"] isEqualToString:pid]) return;
    [ad_peers addObject:@{@"id" : pid, @"name" : ad_str(e[@"name"]) ?: pid, @"model" : ad_str(e[@"model"]) ?: @""}];
  } else if ([type isEqualToString:@"scan_completed"]) {
    ad_send_state = @"found";
  } else if ([type isEqualToString:@"transfer_progress"]) {
    ad_send_done = MAX(ad_num(e[@"transferredBytes"]), 0);
    ad_send_total = ad_num(e[@"totalBytes"]);
  } else if ([type isEqualToString:@"send_completed"]) {
    ad_send_state = @"sent";
    [NSFileManager.defaultManager removeItemAtPath:ad_send_dir error:nil];
    ad_send_files = nil;
  } else if ([type isEqualToString:@"operation_failed"]) {
    ad_send_state = @"failed";
    ad_send_error = ad_str(e[@"message"]) ?: @"failed";
  } else {
    return;
  }
  ad_changed();
}

// `paths` (this Mac's files) put in an outbox of their own, to be sent: then the devices nearby looked for.
static void ad_stage(NSArray<NSURL *> *urls, NSArray<NSData *> *datas, NSArray<NSString *> *names) {
  ad_tx_stop();
  if (ad_send_dir) [NSFileManager.defaultManager removeItemAtPath:ad_send_dir error:nil];
  ad_send_dir = [ad_dir(NSCachesDirectory, @"outbox") stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
  [NSFileManager.defaultManager createDirectoryAtPath:ad_send_dir withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions : @0700} error:nil];
  NSMutableArray *staged = [NSMutableArray array];
  for (NSUInteger i = 0; i < urls.count; i++) {
    NSString *to = [ad_send_dir stringByAppendingPathComponent:urls[i].lastPathComponent];
    // (a link of it where the disk can: the file itself sent, never copied whole)
    if ([NSFileManager.defaultManager linkItemAtPath:urls[i].path toPath:to error:nil] ||
        [NSFileManager.defaultManager copyItemAtPath:urls[i].path toPath:to error:nil])
      [staged addObject:to];
  }
  for (NSUInteger i = 0; i < datas.count; i++) {
    NSString *name = names[i].lastPathComponent.length ? names[i].lastPathComponent : @"file";
    NSString *to = [ad_send_dir stringByAppendingPathComponent:name];
    if ([datas[i] writeToFile:to atomically:YES]) [staged addObject:to];
  }
  ad_send_files = staged;
  ad_send_done = 0;
  ad_send_total = -1;
  if (staged.count) {
    ad_find();
  } else {
    ad_send_state = @"failed";
    ad_send_error = @"nothing";
    ad_changed();
  }
}

static void ad_send_to_peer(NSString *peer) {
  if (!peer.length || ad_send_files.count == 0 || !ad_tool()) return;
  NSMutableArray *args = [@[ @"send", @"--name", ad_name(), @"--to", peer ] mutableCopy];
  for (NSString *f in ad_send_files) [args addObjectsFromArray:@[ @"--file", f ]];
  [args addObjectsFromArray:@[ @"--json", @"--exit-on-stdin-close" ]];
  ad_send_to = peer;
  ad_send_done = 0;
  ad_send_total = -1;
  ad_tx_run_tool(args, @"sending");
}

static void ad_send_cancel(void) {
  ad_tx_stop();
  if (ad_send_dir) [NSFileManager.defaultManager removeItemAtPath:ad_send_dir error:nil];
  ad_send_dir = nil;
  ad_send_files = nil;
  [ad_peers removeAllObjects];
  ad_send_to = nil;
  ad_send_error = nil;
  ad_send_state = @"idle";
  ad_changed();
}

// ---- the calls ----

static void ad_init(void) {
  if (ad_asks) return;
  ad_asks = [NSMutableArray array];
  ad_accepted = [NSMutableDictionary dictionary];
  ad_coming = [NSMutableDictionary dictionary];
  ad_peers = [NSMutableArray array];
}

static NSString *ad_said(void) {
  ad_init();
  if (!ad_tool()) return @"";
  NSMutableArray *names = [NSMutableArray array];
  for (NSString *f in ad_send_files) [names addObject:f.lastPathComponent];
  NSMutableDictionary *send = [@{@"state" : ad_send_state, @"files" : names, @"peers" : ad_peers, @"done" : @(ad_send_done), @"total" : @(ad_send_total)} mutableCopy];
  if (ad_send_to) send[@"to"] = ad_send_to;
  if (ad_send_error) send[@"error"] = ad_send_error;
  NSMutableDictionary *o = [@{
    @"supported" : @YES,
    @"on" : @(ad_on()),
    @"name" : ad_name(),
    @"defaultName" : ad_default_name(),
    @"state" : ad_on() ? ad_state : @"off",
    @"asks" : ad_asks,
    @"receiving" : ad_coming.allValues,
    @"send" : send,
  } mutableCopy];
  if (ad_error) o[@"error"] = ad_error;
  NSData *j = [NSJSONSerialization dataWithJSONObject:o options:0 error:nil];
  return j ? [[NSString alloc] initWithData:j encoding:NSUTF8StringEncoding] : @"";
}

static void ad_act(NSDictionary *a) {
  ad_init();
  NSString *act = ad_str(a[@"act"]);
  if ([act isEqualToString:@"words"]) {
    if ([a[@"words"] isKindOfClass:NSDictionary.class]) ad_words = a[@"words"];
    return;
  }
  if (!ad_tool()) return;
  if ([act isEqualToString:@"set"]) {
    [NSUserDefaults.standardUserDefaults setBool:[a[@"on"] boolValue] forKey:ad_on_key];
    ad_fails = 0;
    ad_error = nil;
    if (ad_on()) ad_rx_start();
    else ad_rx_stop();
    ad_changed();
  } else if ([act isEqualToString:@"name"]) {
    char out[SF_AIRDROP_NAME_MOST + 1];
    NSString *n = ad_str(a[@"name"]) ?: @"";
    if (sf_airdrop_name(n.UTF8String, out) > 0 && ![@(out) isEqualToString:ad_default_name()])
      [NSUserDefaults.standardUserDefaults setObject:@(out) forKey:ad_name_key];
    else
      [NSUserDefaults.standardUserDefaults removeObjectForKey:ad_name_key];
    // (the name is the receiver's from its start: stopped, and started again under it as it ends, ad_rx_ended)
    ad_rx_stop();
    ad_changed();
  } else if ([act isEqualToString:@"answer"]) {
    ad_answer(ad_str(a[@"id"]), [a[@"accept"] boolValue]);
  } else if ([act isEqualToString:@"send_pick"]) {
#ifndef SF_AIRDROP_TEST
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = YES;
    panel.canChooseDirectories = NO;
    panel.allowsMultipleSelection = YES;
    [panel beginWithCompletionHandler:^(NSModalResponse r) {
      if (r == NSModalResponseOK && panel.URLs.count) ad_stage(panel.URLs, @[], @[]);
    }];
#endif
  } else if ([act isEqualToString:@"send_bytes"]) {
    NSData *d = ad_str(a[@"data"]) ? [[NSData alloc] initWithBase64EncodedString:a[@"data"] options:NSDataBase64DecodingIgnoreUnknownCharacters] : nil;
    if (d) ad_stage(@[], @[ d ], @[ ad_str(a[@"name"]) ?: @"file" ]);
  } else if ([act isEqualToString:@"send_find"]) {
    ad_find();
  } else if ([act isEqualToString:@"send_to"]) {
    ad_send_to_peer(ad_str(a[@"peer"]));
  } else if ([act isEqualToString:@"send_cancel"]) {
    ad_send_cancel();
  }
}

void stillfail_airdrop_said_utf8(void (*reply)(void *ctx, const char *utf8, size_t len), void *reply_ctx) {
  @autoreleasepool {
    const char *utf8 = ad_said().UTF8String;
    if (reply && utf8 && *utf8) reply(reply_ctx, utf8, strlen(utf8));
  }
}

void stillfail_airdrop_act_utf8(const char *arg, size_t arg_len) {
  @autoreleasepool {
    NSData *d = [NSData dataWithBytes:arg ? arg : "" length:arg ? arg_len : 0];
    id v = d.length ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
    if ([v isKindOfClass:NSDictionary.class]) ad_act(v);
  }
}

// ---- the panel at the top of the screen ----

#ifdef SF_AIRDROP_TEST
static void ad_panel_update(void) {}
static void ad_panel_received(NSString *sender, NSArray<NSString *> *paths, NSUInteger count) {
  (void)sender;
  (void)count;
  for (NSString *p in paths) [NSFileManager.defaultManager removeItemAtPath:p error:nil];
}
#else
@interface SFAirDropPanel : NSObject <QLPreviewPanelDataSource>
@property(strong) NSPanel *panel;
@property(strong) NSImageView *image;
@property(strong) NSTextField *title;
@property(strong) NSTextField *words;
@property(strong) NSButton *left;
@property(strong) NSButton *right;
@property(copy) NSString *ask;             // the request it asks of, nil once it says what came
@property(strong) NSArray<NSString *> *came;  // what came, kept for 预览 while it shows
@end

static SFAirDropPanel *ad_panel = nil;

static NSTextField *ad_label(CGFloat size, NSFontWeight weight, NSColor *color) {
  NSTextField *t = [NSTextField labelWithString:@""];
  t.font = [NSFont systemFontOfSize:size weight:weight];
  t.textColor = color;
  t.lineBreakMode = NSLineBreakByTruncatingTail;
  t.maximumNumberOfLines = 1;
  return t;
}

@implementation SFAirDropPanel
- (instancetype)init {
  if (!(self = [super init])) return nil;
  NSRect frame = NSMakeRect(0, 0, 400, 84);
  _panel = [[NSPanel alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                                        backing:NSBackingStoreBuffered defer:YES];
  _panel.level = NSStatusWindowLevel;
  _panel.opaque = NO;
  _panel.backgroundColor = NSColor.clearColor;
  _panel.hasShadow = YES;
  _panel.hidesOnDeactivate = NO;
  _panel.releasedWhenClosed = NO;
  _panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorStationary;
  NSVisualEffectView *ground = [[NSVisualEffectView alloc] initWithFrame:frame];
  ground.material = NSVisualEffectMaterialHUDWindow;
  ground.blendingMode = NSVisualEffectBlendingModeBehindWindow;
  ground.state = NSVisualEffectStateActive;
  ground.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
  ground.wantsLayer = YES;
  ground.layer.cornerRadius = 22;
  ground.layer.masksToBounds = YES;
  _panel.contentView = ground;
  _image = [NSImageView imageViewWithImage:NSApp.applicationIconImage ?: [NSImage imageNamed:NSImageNameApplicationIcon]];
  _image.imageScaling = NSImageScaleProportionallyUpOrDown;
  _image.wantsLayer = YES;
  _image.layer.cornerRadius = 8;
  _image.layer.masksToBounds = YES;
  _title = ad_label(13, NSFontWeightSemibold, NSColor.whiteColor);
  _words = ad_label(11, NSFontWeightRegular, [NSColor colorWithWhite:1 alpha:0.7]);
  _left = [NSButton buttonWithTitle:@"" target:self action:@selector(pressLeft:)];
  _right = [NSButton buttonWithTitle:@"" target:self action:@selector(pressRight:)];
  _right.keyEquivalent = @"\r";
  _left.bezelStyle = _right.bezelStyle = NSBezelStyleRounded;
  NSStackView *text = [NSStackView stackViewWithViews:@[ _title, _words ]];
  text.orientation = NSUserInterfaceLayoutOrientationVertical;
  text.alignment = NSLayoutAttributeLeading;
  text.spacing = 2;
  [text setContentCompressionResistancePriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
  NSStackView *row = [NSStackView stackViewWithViews:@[ _image, text, _left, _right ]];
  row.orientation = NSUserInterfaceLayoutOrientationHorizontal;
  row.alignment = NSLayoutAttributeCenterY;
  row.spacing = 10;
  row.edgeInsets = NSEdgeInsetsMake(14, 16, 14, 16);
  row.translatesAutoresizingMaskIntoConstraints = NO;
  [ground addSubview:row];
  [NSLayoutConstraint activateConstraints:@[
    [row.leadingAnchor constraintEqualToAnchor:ground.leadingAnchor], [row.trailingAnchor constraintEqualToAnchor:ground.trailingAnchor],
    [row.topAnchor constraintEqualToAnchor:ground.topAnchor], [row.bottomAnchor constraintEqualToAnchor:ground.bottomAnchor],
    [_image.widthAnchor constraintEqualToConstant:48], [_image.heightAnchor constraintEqualToConstant:48]
  ]];
  return self;
}
// At the top of the screen in the middle, under the notch where there is one, the menu bar where not.
- (void)place {
  NSScreen *screen = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
  NSRect f = screen.frame;
  CGFloat top = NSMaxY(screen.visibleFrame);
  if (@available(macOS 12.0, *)) {
    if (screen.safeAreaInsets.top > 0) top = NSMaxY(f) - screen.safeAreaInsets.top;
  }
  NSRect r = self.panel.frame;
  [self.panel setFrameOrigin:NSMakePoint(NSMidX(f) - r.size.width / 2, top - r.size.height - 8)];
}
- (void)show {
  [self place];
  [self.panel orderFrontRegardless];
}
- (void)hide {
  [self.panel orderOut:nil];
  for (NSString *p in self.came) [NSFileManager.defaultManager removeItemAtPath:p error:nil];
  self.came = nil;
  self.ask = nil;
}
- (void)pressLeft:(id)sender {
  (void)sender;
  if (self.ask) {
    ad_answer(self.ask, NO);
  } else {
    [self preview];
  }
}
- (void)pressRight:(id)sender {
  (void)sender;
  if (self.ask) {
    ad_answer(self.ask, YES);
  } else {
    [self hide];
    [NSApp activateIgnoringOtherApps:YES];
  }
}
- (void)preview {
  if (self.came.count == 0) return;
  [NSApp activateIgnoringOtherApps:YES];
  QLPreviewPanel *ql = [QLPreviewPanel sharedPreviewPanel];
  ql.dataSource = self;
  [ql reloadData];
  [ql makeKeyAndOrderFront:nil];
}
- (NSInteger)numberOfPreviewItemsInPreviewPanel:(QLPreviewPanel *)panel {
  (void)panel;
  return (NSInteger)self.came.count;
}
- (id<QLPreviewItem>)previewPanel:(QLPreviewPanel *)panel previewItemAtIndex:(NSInteger)index {
  (void)panel;
  return [NSURL fileURLWithPath:self.came[(NSUInteger)index]];
}
@end

static NSString *ad_what(NSDictionary *ask) {
  NSArray *files = ask[@"files"];
  NSUInteger n = files.count + [ask[@"links"] count];
  if (files.count == 1 && [ask[@"links"] count] == 0) return files[0][@"name"];
  return ad_fill(ad_word(@"items", @"{n} items"), @{@"n" : [NSString stringWithFormat:@"%lu", (unsigned long)n]});
}

// What the panel shows now: the first ask waiting while the app is not in front; gone where none waits.
static void ad_panel_update(void) {
  if (ad_panel.ask && !ad_ask_of(ad_panel.ask)) [ad_panel hide];
  if (NSApp.isActive || ad_asks.count == 0) {
    if (ad_panel.ask) [ad_panel hide];
    return;
  }
  NSDictionary *ask = ad_asks.firstObject;
  if (!ad_panel) ad_panel = [SFAirDropPanel new];
  if ([ad_panel.ask isEqualToString:ask[@"id"]]) return;
  for (NSString *p in ad_panel.came) [NSFileManager.defaultManager removeItemAtPath:p error:nil];
  ad_panel.came = nil;
  ad_panel.ask = ask[@"id"];
  NSString *sender = [ask[@"sender"] length] ? ask[@"sender"] : ad_word(@"someone", @"Someone nearby");
  ad_panel.title.stringValue = ad_fill(ad_word(@"ask", @"{name} wants to AirDrop"), @{@"name" : sender});
  ad_panel.words.stringValue = ad_what(ask);
  NSArray *files = ask[@"files"];
  NSString *ext = files.count ? [files[0][@"name"] pathExtension] : @"";
  UTType *type = ext.length ? [UTType typeWithFilenameExtension:ext] : nil;
  ad_panel.image.image = type ? [NSWorkspace.sharedWorkspace iconForContentType:type] : NSApp.applicationIconImage;
  ad_panel.left.title = ad_word(@"decline", @"Decline");
  ad_panel.left.hidden = NO;
  ad_panel.right.title = ad_word(@"accept", @"Accept");
  [ad_panel show];
}

// What came of an accepted request, said in the panel while the app is not in front (its first file's QuickLook
// thumbnail, 预览, 打开), its files kept until the panel goes; let go of at once where the app is in front.
static void ad_panel_received(NSString *sender, NSArray<NSString *> *paths, NSUInteger count) {
  if (NSApp.isActive || count == 0) {
    for (NSString *p in paths) [NSFileManager.defaultManager removeItemAtPath:p error:nil];
    return;
  }
  if (!ad_panel) ad_panel = [SFAirDropPanel new];
  [ad_panel hide];
  ad_panel.came = paths;
  ad_panel.title.stringValue = ad_fill(ad_word(@"received", @"Received from {name}"), @{@"name" : sender.length ? sender : @"AirDrop"});
  ad_panel.words.stringValue = ad_fill(ad_word(@"inDraft", @"{n} in the draft"), @{@"n" : [NSString stringWithFormat:@"%lu", (unsigned long)count]});
  ad_panel.left.title = ad_word(@"preview", @"Preview");
  ad_panel.left.hidden = paths.count == 0;
  ad_panel.right.title = ad_word(@"open", @"Open");
  ad_panel.image.image = NSApp.applicationIconImage;
  [ad_panel show];
  if (paths.count) {
    QLThumbnailGenerationRequest *rq = [[QLThumbnailGenerationRequest alloc] initWithFileAtURL:[NSURL fileURLWithPath:paths[0]]
                                                                                         size:CGSizeMake(48, 48)
                                                                                        scale:NSScreen.mainScreen.backingScaleFactor ?: 2
                                                                          representationTypes:QLThumbnailGenerationRequestRepresentationTypeAll];
    NSArray *shown = paths;
    [QLThumbnailGenerator.sharedGenerator generateBestRepresentationForRequest:rq completionHandler:^(QLThumbnailRepresentation *t, NSError *err) {
      (void)err;
      NSImage *image = t.NSImage;
      if (!image) return;
      dispatch_async(dispatch_get_main_queue(), ^{
        if (ad_panel.came == shown) ad_panel.image.image = image;
      });
    }];
  }
  // (said for a while, then gone with what it kept)
  SFAirDropPanel *p = ad_panel;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    if (p.came == paths && !p.ask && !QLPreviewPanel.sharedPreviewPanelExists) [p hide];
  });
}
#endif

// Started as the app starts where this Mac is shown in AirDrop (its switch kept on), ended as it quits; the panel
// follows the app to the front and away.
void stillfail_airdrop_mac_init(void) {
#ifndef SF_AIRDROP_TEST
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    dispatch_async(dispatch_get_main_queue(), ^{
      ad_init();
      NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
      [nc addObserverForName:NSApplicationWillTerminateNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
        (void)n;
        ad_rx_stop();
        ad_tx_stop();
      }];
      [nc addObserverForName:NSApplicationDidBecomeActiveNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
        (void)n;
        ad_panel_update();
      }];
      [nc addObserverForName:NSApplicationDidResignActiveNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
        (void)n;
        ad_panel_update();
      }];
      if (ad_on()) ad_rx_start();
    });
  });
#endif
}
#ifndef SF_AIRDROP_TEST
__attribute__((constructor)) static void ad_at_start(void) { stillfail_airdrop_mac_init(); }
#endif
#endif
