// Tests <data>/stopped sentinel writing and clearing in stillfail_station_apple.m without invoking real launchctl.
//   clang -fobjc-arc -Wall -Wextra -Werror -Wno-unused-function -fsanitize=address,undefined -Ipion/app/native \
//     -framework Cocoa pion/app/packages/stillfail_host/native/stillfail_station_apple_test.m -o t && ./t
#define SF_STATION_APPLE_TEST 1
#include "stillfail_station_apple.m"
#include <assert.h>
#include <sys/stat.h>
#include <sys/wait.h>

static int bad;
static NSString *fake_launchctl_error = nil;
static NSString *watched_stopped_path = nil;
static NSMutableArray<NSString *> *launchctl_calls = nil;
static NSMutableArray<NSNumber *> *launchctl_saw_stopped = nil;

void invar_host_app_calls_utf8(invar_app_said_utf8_fn said, invar_app_tell_utf8_fn tell) {
  (void)said;
  (void)tell;
}
void mb_post(const char *c, const char *j, size_t n, const uint8_t *b, size_t m) {
  (void)c;
  (void)j;
  (void)n;
  (void)b;
  (void)m;
}
int sf_speech_said_utf8(const char *n, size_t l, invar_utf8_sink_fn r, void *c) {
  (void)n;
  (void)l;
  (void)r;
  (void)c;
  return 0;
}
int sf_speech_tell_utf8(const char *n, size_t l, const char *a, size_t m) {
  (void)n;
  (void)l;
  (void)a;
  (void)m;
  return 0;
}
int sf_permissions_said_utf8(const char *n, size_t l, invar_utf8_sink_fn r, void *c) {
  (void)n;
  (void)l;
  (void)r;
  (void)c;
  return 0;
}
int sf_permissions_tell_utf8(const char *n, size_t l, const char *a, size_t m) {
  (void)n;
  (void)l;
  (void)a;
  (void)m;
  return 0;
}
int sf_handover_said_utf8(const char *n, size_t l, invar_utf8_sink_fn r, void *c) {
  (void)n;
  (void)l;
  (void)r;
  (void)c;
  return 0;
}
int sf_handover_tell_utf8(const char *n, size_t l, const char *a, size_t m) {
  (void)n;
  (void)l;
  (void)a;
  (void)m;
  return 0;
}

static NSString *local_launchctl(NSArray<NSString *> *args) {
  @synchronized(launchctl_calls) {
    NSString *cmd = args.count ? args[0] : @"";
    [launchctl_calls addObject:cmd];
    BOOL exists = watched_stopped_path && [NSFileManager.defaultManager fileExistsAtPath:watched_stopped_path];
    [launchctl_saw_stopped addObject:@(exists)];
    return fake_launchctl_error;
  }
}

static void check(BOOL ok, const char *what) {
  if (ok) return;
  printf("stillfail_station_apple_test: FAIL: %s\n", what);
  bad = 1;
}

static BOOL is_empty_file(NSString *path) {
  struct stat st;
  return lstat(path.fileSystemRepresentation, &st) == 0 && S_ISREG(st.st_mode) && st.st_size == 0;
}

static void run_act(NSString *verb) {
  sf_station_act(verb);
  for (int i = 0; i < 400 && local_doing != nil; i++) {
    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
  }
  check(local_doing == nil, "action finished");
}

static void reset_launchctl(NSString *stopped_path, NSString *err) {
  @synchronized(launchctl_calls) {
    watched_stopped_path = stopped_path;
    fake_launchctl_error = err;
    [launchctl_calls removeAllObjects];
    [launchctl_saw_stopped removeAllObjects];
  }
}

static pid_t spawn_sleeper(void) {
  pid_t pid = fork();
  if (pid == 0) {
    sleep(30);
    _exit(0);
  }
  assert(pid > 0);
  return pid;
}

static void write_station_json(NSString *data, pid_t pid) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *run = [data stringByAppendingPathComponent:@"run"];
  assert([fm createDirectoryAtPath:run withIntermediateDirectories:YES attributes:nil error:nil]);
  NSString *json = [NSString stringWithFormat:@"{\"pid\":%d,\"version\":\"1\"}\n", (int)pid];
  assert([json writeToFile:[run stringByAppendingPathComponent:@"station.json"]
                atomically:YES
                  encoding:NSUTF8StringEncoding
                     error:nil]);
}

int main(void) {
  @autoreleasepool {
    launchctl_calls = [NSMutableArray array];
    launchctl_saw_stopped = [NSMutableArray array];

    const char *tmp = getenv("TMPDIR");
    if (!tmp || !*tmp) {
      fprintf(stderr, "stillfail_station_apple_test: TMPDIR not set\n");
      return 1;
    }
    char tmpl[PATH_MAX];
    int tn = snprintf(tmpl, sizeof tmpl, "%s%sstillfail-station-apple-test-XXXXXX",
                      tmp, tmp[strlen(tmp) - 1] == '/' ? "" : "/");
    assert(tn > 0 && (size_t)tn < sizeof tmpl);
    char *made = mkdtemp(tmpl);
    assert(made != NULL);
    char resolved[PATH_MAX];
    assert(realpath(made, resolved) != NULL);
    // Set HOME and CFFIXED_USER_HOME before the first Foundation call so NSHomeDirectory() cannot touch real data.
    setenv("HOME", resolved, 1);
    setenv("CFFIXED_USER_HOME", resolved, 1);
    setenv("STILLFAIL_STATION_ID", "monoid", 1);
    setenv("STILLFAIL_STATION_LABEL", "build.monoid.station", 1);
    NSString *root = @(resolved);
    setenv("STILLFAIL_CARRIED_STATION", [root stringByAppendingPathComponent:@"no-carried"].fileSystemRepresentation, 1);
    unsetenv("STILLFAIL_ISOLATED_STATION");

    NSFileManager *fm = NSFileManager.defaultManager;
    // Refuse to run unless Foundation honored the temp HOME so real user data is never touched.
    char home_resolved[PATH_MAX];
    if (!realpath(NSHomeDirectory().fileSystemRepresentation, home_resolved) || strcmp(home_resolved, resolved) != 0) {
      fprintf(stderr, "stillfail_station_apple_test: NSHomeDirectory()=%s != %s\n",
              NSHomeDirectory().fileSystemRepresentation, resolved);
      [fm removeItemAtPath:root error:nil];
      return 1;
    }

    NSString *missing = [root stringByAppendingPathComponent:@"missing"];
    local_stopped_write(missing);
    check(![fm fileExistsAtPath:missing], "missing data dir not created");
    local_stopped_clear(missing);

    NSString *plain = [root stringByAppendingPathComponent:@"plain"];
    assert([fm createFileAtPath:plain contents:[@"x" dataUsingEncoding:NSUTF8StringEncoding] attributes:nil]);
    local_stopped_write(plain);
    check([[NSString stringWithContentsOfFile:plain encoding:NSUTF8StringEncoding error:nil] isEqualToString:@"x"],
          "regular file data path untouched");

    NSString *dangling = [root stringByAppendingPathComponent:@"dangling"];
    assert([fm createSymbolicLinkAtPath:dangling withDestinationPath:missing error:nil]);
    local_stopped_write(dangling);
    check(![fm fileExistsAtPath:missing], "dangling symlink target not created");

    NSString *target = [root stringByAppendingPathComponent:@"target"];
    NSString *link = [root stringByAppendingPathComponent:@"link"];
    assert([fm createDirectoryAtPath:target withIntermediateDirectories:YES attributes:nil error:nil]);
    assert([fm createSymbolicLinkAtPath:link withDestinationPath:target error:nil]);
    local_stopped_write(link);
    check(is_empty_file([target stringByAppendingPathComponent:@"stopped"]), "symlink to dir writes empty sentinel");
    local_stopped_clear(link);
    check(![fm fileExistsAtPath:[target stringByAppendingPathComponent:@"stopped"]], "symlink to dir clears sentinel");

    NSString *data = [root stringByAppendingPathComponent:@".monoid"];
    NSString *stopped = [data stringByAppendingPathComponent:@"stopped"];
    NSString *uninstalled = [data stringByAppendingPathComponent:@"uninstalled"];
    assert([fm createDirectoryAtPath:data withIntermediateDirectories:YES attributes:nil error:nil]);

    // noService: stop must not write stopped.
    reset_launchctl(stopped, nil);
    run_act(@"stop");
    check([local_failed isEqualToString:@"noService"], "stop without service/pid fails noService");
    check(![fm fileExistsAtPath:stopped], "noService stop does not write stopped");

    // Manual station (pid != 0, no plist): byHand does not clear; stop writes stopped before SIGTERM.
    pid_t child = spawn_sleeper();
    write_station_json(data, child);
    local_stopped_write(data);
    run_act(@"start");
    check([local_failed isEqualToString:@"byHand"], "manual start fails byHand");
    check([fm fileExistsAtPath:stopped], "manual byHand start preserves stopped");
    [fm removeItemAtPath:stopped error:nil];

    run_act(@"stop");
    check(local_failed == nil, "manual stop succeeds");
    check(is_empty_file(stopped), "manual stop writes empty stopped");
    int status = 0;
    pid_t reaped = waitpid(child, &status, 0);
    check(reaped == child && WIFSIGNALED(status) && WTERMSIG(status) == SIGTERM, "manual stop signals child");
    [fm removeItemAtPath:[data stringByAppendingPathComponent:@"run/station.json"] error:nil];

    // open without service clears stopped even when no carried station exists.
    NSString *open_err = local_open(data, nil);
    check(open_err != nil, "open without carried station reports error");
    check(![fm fileExistsAtPath:stopped], "open without service clears stopped");

    // Service-managed station (plist present, pid == 0).
    NSString *agents = [root stringByAppendingPathComponent:@"Library/LaunchAgents"];
    assert([fm createDirectoryAtPath:agents withIntermediateDirectories:YES attributes:nil error:nil]);
    assert([@"plist" writeToFile:[agents stringByAppendingPathComponent:@"build.monoid.station.plist"]
                      atomically:YES
                        encoding:NSUTF8StringEncoding
                           error:nil]);

    // stop writes empty stopped BEFORE disable/bootout are invoked.
    reset_launchctl(stopped, nil);
    run_act(@"stop");
    check(local_failed == nil, "service stop succeeds");
    check([launchctl_calls isEqualToArray:(@[ @"disable", @"bootout" ])], "service stop calls disable then bootout");
    check([launchctl_saw_stopped isEqualToArray:(@[ @YES, @YES ])], "service stop writes stopped before launchctl");
    check(is_empty_file(stopped), "service stop leaves empty stopped");

    // start removes stopped and uninstalled BEFORE enable/kickstart.
    assert([fm createFileAtPath:uninstalled contents:[NSData data] attributes:nil]);
    reset_launchctl(stopped, nil);
    run_act(@"start");
    check(local_failed == nil, "service start succeeds");
    check([launchctl_calls isEqualToArray:(@[ @"enable", @"kickstart" ])], "service start calls enable then kickstart");
    check([launchctl_saw_stopped isEqualToArray:(@[ @NO, @NO ])], "service start clears stopped before launchctl");
    check(![fm fileExistsAtPath:stopped] && ![fm fileExistsAtPath:uninstalled], "service start clears both sentinels");

    // restart truncates nothing leftover — removes existing stopped before enable/kickstart -k.
    assert([fm createFileAtPath:stopped contents:[@"stale" dataUsingEncoding:NSUTF8StringEncoding] attributes:nil]);
    reset_launchctl(stopped, nil);
    run_act(@"restart");
    check(local_failed == nil, "service restart succeeds");
    check([launchctl_calls isEqualToArray:(@[ @"enable", @"kickstart" ])], "service restart calls enable then kickstart");
    check([launchctl_saw_stopped isEqualToArray:(@[ @NO, @NO ])], "service restart clears stopped before launchctl");
    check(![fm fileExistsAtPath:stopped], "service restart leaves stopped gone");

    // stop truncates a non-empty stopped file to empty.
    assert([fm createFileAtPath:stopped contents:[@"stale" dataUsingEncoding:NSUTF8StringEncoding] attributes:nil]);
    reset_launchctl(stopped, nil);
    run_act(@"stop");
    check(is_empty_file(stopped), "service stop truncates existing stopped to empty");

    // open with service clears stopped before enable (return error to skip the 60s door wait).
    reset_launchctl(stopped, @"mocked");
    run_act(@"open");
    check([local_failed isEqualToString:@"mocked"], "service open returns mocked error promptly");
    check(launchctl_calls.count > 0 && [launchctl_calls[0] isEqualToString:@"enable"], "service open calls enable");
    check([launchctl_saw_stopped[0] isEqualToValue:@NO], "service open clears stopped before launchctl");
    check(![fm fileExistsAtPath:stopped], "service open leaves stopped gone");

    [fm removeItemAtPath:root error:nil];
    if (!bad) printf("stillfail_station_apple_test: ok\n");
    return bad;
  }
}
