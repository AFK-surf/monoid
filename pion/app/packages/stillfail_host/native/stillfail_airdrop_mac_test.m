// Unit tests for stillfail_airdrop_mac.m's receiving and sending as `opendropkit`'s events drive them, with no child
// run: what `airdrop` says, the one approval line written (an id that is not one refused), a request answered twice
// written once, saved files handed over only from inside the inbox (each with its bytes, then let go of), links alone
// handed over at the answer, a peer found and the send's end.
// Run on macOS (and in pipeline.yml `check-mac`):
//   clang -fobjc-arc -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-function -fsanitize=address,undefined \
//     -Ipion/app/native -framework Foundation -framework AppKit -framework Quartz -framework QuickLookThumbnailing \
//     -framework UniformTypeIdentifiers pion/app/packages/stillfail_host/native/stillfail_airdrop_mac_test.m -o /tmp/airdrop_test
//   /tmp/airdrop_test
#define SF_AIRDROP_TEST
#include <stdint.h>
#include <stdio.h>
#import <Foundation/Foundation.h>

static NSMutableArray<NSArray *> *posted;  // [channel, json, bytes]
void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  [posted addObject:@[ @(channel), [[NSString alloc] initWithBytes:json length:len encoding:NSUTF8StringEncoding],
                       bytes ? [NSData dataWithBytes:bytes length:blen] : NSNull.null ]];
}
void mb_post_drop(const char *channel) { (void)channel; }

#include "stillfail_airdrop_mac.m"

static int bad = 0;
static void check(int cond, const char *what) {
  if (!cond) {
    printf("stillfail_airdrop_mac_test: FAIL: %s\n", what);
    bad++;
  }
}

static NSDictionary *said(void) {
  NSString *s = ad_said();
  if (!s.length) return nil;
  return [NSJSONSerialization JSONObjectWithData:[s dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
}
static NSArray *posts_on(NSString *channel) {
  NSMutableArray *out = [NSMutableArray array];
  for (NSArray *p in posted) if ([p[0] isEqualToString:channel]) [out addObject:p];
  return out;
}
static NSDictionary *json_of(NSArray *post) {
  return [NSJSONSerialization JSONObjectWithData:[post[1] dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
}
static NSString *read_all(int fd) {
  char buf[4096];
  ssize_t n = read(fd, buf, sizeof buf);
  return n > 0 ? [[NSString alloc] initWithBytes:buf length:(NSUInteger)n encoding:NSUTF8StringEncoding] : @"";
}

int main(void) {
  @autoreleasepool {
    posted = [NSMutableArray array];
    NSString *tmp = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    [NSFileManager.defaultManager createDirectoryAtPath:tmp withIntermediateDirectories:YES attributes:nil error:nil];
    setenv("STILLFAIL_AIRDROP_DIR", tmp.fileSystemRepresentation, 1);

    // no opendropkit: nothing said, nothing done
    setenv("STILLFAIL_OPENDROPKIT", "/nowhere/opendropkit", 1);
    check([ad_said() isEqualToString:@""], "no tool: nothing said");
    setenv("STILLFAIL_OPENDROPKIT", "/usr/bin/true", 1);
    [NSUserDefaults.standardUserDefaults removeObjectForKey:ad_on_key];
    [NSUserDefaults.standardUserDefaults removeObjectForKey:ad_name_key];
    NSDictionary *s = said();
    check([s[@"supported"] boolValue], "supported");
    check(![s[@"on"] boolValue] && [s[@"state"] isEqualToString:@"off"], "off at first");
    check([s[@"name"] length] > 0 && [s[@"defaultName"] length] > 0, "this Mac's name");

    // a name of its own, kept cut and trimmed; the default name given back clears it
    stillfail_airdrop_act_utf8("{\"act\":\"name\",\"name\":\"  Studio  \"}", 35);
    check([said()[@"name"] isEqualToString:@"Studio"], "name kept, trimmed");
    NSString *back = [NSString stringWithFormat:@"{\"act\":\"name\",\"name\":\"%@\"}", ad_default_name()];
    ad_act([NSJSONSerialization JSONObjectWithData:[back dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil]);
    check([NSUserDefaults.standardUserDefaults objectForKey:ad_name_key] == nil, "default name: nothing kept");

    // the receiver as its events say it, its stdin a pipe here
    int fds[2];
    check(pipe(fds) == 0, "pipe");
    ad_rx_in = fds[1];
    [NSUserDefaults.standardUserDefaults setBool:YES forKey:ad_on_key];
    ad_rx_heard(@{@"version" : @1, @"type" : @"listening", @"port" : @5000});
    check([said()[@"state"] isEqualToString:@"on"], "listening: on");

    NSString *rid = @"0F8FAD5B-D9CB-469F-A165-70867728950E";
    ad_rx_heard(@{@"version" : @1, @"type" : @"approval_requested", @"requestId" : rid, @"senderName" : @"Zanwei's iPhone",
                  @"files" : @[ @{@"name" : @"../../IMG_0001.HEIC", @"isDirectory" : @NO, @"size" : @123} ], @"linkCount" : @1,
                  @"links" : @[ @"https://example.com/a", @"javascript:alert(1)" ]});
    ad_rx_heard(@{@"version" : @1, @"type" : @"approval_requested", @"requestId" : @"bad\"id", @"files" : @[]});
    NSArray *asks = said()[@"asks"];
    check(asks.count == 1, "one ask (an id that is not one let go of)");
    check([asks[0][@"sender"] isEqualToString:@"Zanwei's iPhone"], "its sender");
    check([asks[0][@"files"][0][@"name"] isEqualToString:@"IMG_0001.HEIC"], "a file's name alone");
    check([asks[0][@"links"] count] == 1, "an http(s) link alone");

    stillfail_airdrop_act_utf8([[NSString stringWithFormat:@"{\"act\":\"answer\",\"id\":\"%@\",\"accept\":true}", rid] UTF8String],
                               strlen([[NSString stringWithFormat:@"{\"act\":\"answer\",\"id\":\"%@\",\"accept\":true}", rid] UTF8String]));
    NSString *line = read_all(fds[0]);
    check([line isEqualToString:[NSString stringWithFormat:@"{\"type\":\"approval_response\",\"requestId\":\"%@\",\"accept\":true}\n", rid]],
          "the approval line");
    check([said()[@"asks"] count] == 0, "answered: no longer asked");
    // answered again (the panel's after the app's): nothing written
    ad_answer(rid, NO);
    fcntl(fds[0], F_SETFL, O_NONBLOCK);
    check([read_all(fds[0]) isEqualToString:@""], "answered once");

    ad_rx_heard(@{@"version" : @1, @"type" : @"transfer_progress", @"requestId" : rid, @"direction" : @"receive", @"phase" : @"transferring",
                  @"transferredBytes" : @50, @"totalBytes" : @100});
    NSArray *coming = said()[@"receiving"];
    check(coming.count == 1 && [coming[0][@"done"] doubleValue] == 50 && [coming[0][@"total"] doubleValue] == 100, "how far");

    // saved: one inside the inbox (relative and absolute), one outside refused
    NSString *inbox = ad_inbox();
    [@"hello" writeToFile:[inbox stringByAppendingPathComponent:@"IMG_0001.HEIC"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [@"x" writeToFile:[inbox stringByAppendingPathComponent:@"b.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSString *outside = [tmp stringByAppendingPathComponent:@"secret.txt"];
    [@"secret" writeToFile:outside atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [posted removeAllObjects];
    ad_rx_heard(@{@"version" : @1, @"type" : @"transfer_saved", @"requestId" : rid,
                  @"paths" : @[ [inbox stringByAppendingPathComponent:@"IMG_0001.HEIC"], @"b.txt", outside ], @"complete" : @YES});
    NSArray *files = posts_on(@"native:airdrop.file");
    check(files.count == 2, "two files handed over");
    check([json_of(files[0])[@"name"] isEqualToString:@"IMG_0001.HEIC"] && [json_of(files[0])[@"count"] intValue] == 2, "its meta");
    check([[[NSString alloc] initWithData:files[0][2] encoding:NSUTF8StringEncoding] isEqualToString:@"hello"], "its bytes");
    NSArray *done = posts_on(@"native:airdrop.done");
    check(done.count == 1, "done said once");
    NSDictionary *d = json_of(done[0]);
    check([d[@"count"] intValue] == 2 && [d[@"sender"] isEqualToString:@"Zanwei's iPhone"], "done: count, sender");
    check([d[@"failed"] containsObject:@"secret.txt"], "outside the inbox refused");
    check([d[@"links"] count] == 1, "the ask's links with it");
    check(![NSFileManager.defaultManager fileExistsAtPath:[inbox stringByAppendingPathComponent:@"b.txt"]], "handed over: let go of");
    check([NSFileManager.defaultManager fileExistsAtPath:outside], "outside: untouched");
    check([said()[@"receiving"] count] == 0, "no longer coming");

    // links alone: handed over as they are accepted
    [posted removeAllObjects];
    ad_rx_heard(@{@"version" : @1, @"type" : @"approval_requested", @"requestId" : @"abc-2", @"files" : @[], @"links" : @[ @"https://x.y" ]});
    ad_answer(@"abc-2", YES);
    done = posts_on(@"native:airdrop.done");
    check(done.count == 1 && [json_of(done[0])[@"links"][0] isEqualToString:@"https://x.y"], "links handed over at once");
    read_all(fds[0]);

    // a request failed after it was accepted: said as done with its error
    ad_rx_heard(@{@"version" : @1, @"type" : @"approval_requested", @"requestId" : @"abc-3", @"files" : @[ @{@"name" : @"a"} ]});
    ad_answer(@"abc-3", YES);
    [posted removeAllObjects];
    ad_rx_heard(@{@"version" : @1, @"type" : @"transfer_failed", @"requestId" : @"abc-3", @"message" : @"cancelled"});
    done = posts_on(@"native:airdrop.done");
    check(done.count == 1 && [json_of(done[0])[@"error"] isEqualToString:@"cancelled"], "failed said");
    close(fds[0]);
    close(fds[1]);
    ad_rx_in = -1;

    // sending: peers found, one with an error left out, the same twice once; sent
    ad_send_files = @[ @"/tmp/x" ];
    ad_tx_heard(@{@"version" : @1, @"type" : @"peer", @"id" : @"p1", @"name" : @"iPhone", @"model" : @"iPhone"});
    ad_tx_heard(@{@"version" : @1, @"type" : @"peer", @"id" : @"p1", @"name" : @"iPhone"});
    ad_tx_heard(@{@"version" : @1, @"type" : @"peer", @"id" : @"p2", @"error" : @"refused"});
    ad_tx_heard(@{@"version" : @1, @"type" : @"scan_completed", @"truncated" : @NO, @"count" : @2});
    NSDictionary *send = said()[@"send"];
    check([send[@"peers"] count] == 1 && [send[@"peers"][0][@"name"] isEqualToString:@"iPhone"], "one peer");
    check([send[@"state"] isEqualToString:@"found"], "found");
    ad_send_state = @"sending";
    ad_tx_heard(@{@"version" : @1, @"type" : @"transfer_progress", @"direction" : @"send", @"transferredBytes" : @10, @"totalBytes" : @20});
    check([said()[@"send"][@"done"] doubleValue] == 10, "sending: how far");
    ad_tx_heard(@{@"version" : @1, @"type" : @"send_completed", @"peerId" : @"p1"});
    check([said()[@"send"][@"state"] isEqualToString:@"sent"], "sent");
    ad_tx_heard(@{@"version" : @1, @"type" : @"operation_failed", @"message" : @"busy"});
    check([said()[@"send"][@"state"] isEqualToString:@"failed"] && [said()[@"send"][@"error"] isEqualToString:@"busy"], "failed, why");

    [NSUserDefaults.standardUserDefaults removeObjectForKey:ad_on_key];
    [NSFileManager.defaultManager removeItemAtPath:tmp error:nil];
  }
  if (bad) return 1;
  printf("stillfail_airdrop_mac_test: ok\n");
  return 0;
}
