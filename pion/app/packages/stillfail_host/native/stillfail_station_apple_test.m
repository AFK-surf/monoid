// Tests <data>/stopped sentinel writing and clearing in stillfail_station_apple.m without invoking real launchctl.
//   clang -fobjc-arc -Wall -Wextra -Werror -Wno-unused-function -fsanitize=address,undefined -Ipion/app/native \
//     -framework Cocoa pion/app/packages/stillfail_host/native/stillfail_station_apple_test.m -o t && ./t
#define SF_STATION_APPLE_TEST 1
#include "stillfail_station_apple.m"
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

static void must(BOOL ok, const char *what) {
  if (ok) return;
  fprintf(stderr, "stillfail_station_apple_test: ABORT: %s\n", what);
  exit(2);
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

static volatile sig_atomic_t child_got_term;
static void child_on_term(int sig) {
  (void)sig;
  child_got_term = 1;
}

// Spawn a lightweight child that waits for SIGTERM (bounded by alarm) and reports whether stopped_path already existed
// as an empty regular file when SIGTERM arrived.
static pid_t spawn_signal_probe(const char *stopped_path, int *read_fd) {
  int fds[2];
  must(pipe(fds) == 0, "pipe");
  pid_t pid = fork();
  must(pid >= 0, "fork");
  if (pid == 0) {
    close(fds[0]);
    child_got_term = 0;
    sigset_t block, oldset;
    sigemptyset(&block);
    sigaddset(&block, SIGTERM);
    sigprocmask(SIG_BLOCK, &block, &oldset);
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = child_on_term;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    char ready = 'R';
    must(write(fds[1], &ready, 1) == 1, "probe ready write");
    alarm(5);
    while (!child_got_term) sigsuspend(&oldset);
    struct stat st;
    char result = (lstat(stopped_path, &st) == 0 && S_ISREG(st.st_mode) && st.st_size == 0) ? 'Y' : 'N';
    (void)write(fds[1], &result, 1);
    close(fds[1]);
    _exit(0);
  }
  close(fds[1]);
  char ready = 0;
  must(read(fds[0], &ready, 1) == 1 && ready == 'R', "probe ready read");
  *read_fd = fds[0];
  return pid;
}

static void write_station_json(NSString *data, pid_t pid) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *run = [data stringByAppendingPathComponent:@"run"];
  must([fm createDirectoryAtPath:run withIntermediateDirectories:YES attributes:nil error:nil], "mkdir run");
  NSString *json = [NSString stringWithFormat:@"{\"pid\":%d,\"version\":\"1\"}\n", (int)pid];
  must([json writeToFile:[run stringByAppendingPathComponent:@"station.json"]
              atomically:YES
                encoding:NSUTF8StringEncoding
                   error:nil],
       "write station.json");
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
    must(tn > 0 && (size_t)tn < sizeof tmpl, "mkdtemp template");
    char *made = mkdtemp(tmpl);
    must(made != NULL, "mkdtemp");
    char resolved[PATH_MAX];
    char *rp = realpath(made, resolved);
    must(rp != NULL, "realpath");
    // Set HOME and CFFIXED_USER_HOME before the first Foundation home lookup so NSHomeDirectory() cannot touch real data.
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
    check(local_stopped_write(missing) == nil, "missing data dir write is no-op");
    check(![fm fileExistsAtPath:missing], "missing data dir not created");
    check(local_stopped_clear(missing) == nil, "missing data dir clear is no-op");

    NSString *plain = [root stringByAppendingPathComponent:@"plain"];
    must([fm createFileAtPath:plain contents:[@"x" dataUsingEncoding:NSUTF8StringEncoding] attributes:nil], "create plain");
    check(local_stopped_write(plain) == nil, "regular file data path write is no-op");
    check([[NSString stringWithContentsOfFile:plain encoding:NSUTF8StringEncoding error:nil] isEqualToString:@"x"],
          "regular file data path untouched");
    check(local_stopped_clear(plain) == nil, "regular file data path clear is no-op");

    NSString *dangling = [root stringByAppendingPathComponent:@"dangling"];
    must([fm createSymbolicLinkAtPath:dangling withDestinationPath:missing error:nil], "create dangling symlink");
    check(local_stopped_write(dangling) == nil, "dangling symlink data dir write is no-op");
    check(![fm fileExistsAtPath:missing], "dangling symlink target not created");

    NSString *target = [root stringByAppendingPathComponent:@"target"];
    NSString *link = [root stringByAppendingPathComponent:@"link"];
    must([fm createDirectoryAtPath:target withIntermediateDirectories:YES attributes:nil error:nil], "mkdir target");
    must([fm createSymbolicLinkAtPath:link withDestinationPath:target error:nil], "create dir symlink");
    check(local_stopped_write(link) == nil, "symlink to dir write succeeds");
    check(is_empty_file([target stringByAppendingPathComponent:@"stopped"]), "symlink to dir writes empty sentinel");
    check(local_stopped_clear(link) == nil, "symlink to dir clear succeeds");
    check(![fm fileExistsAtPath:[target stringByAppendingPathComponent:@"stopped"]], "symlink to dir clears sentinel");

    NSString *data = [root stringByAppendingPathComponent:@".monoid"];
    NSString *stopped = [data stringByAppendingPathComponent:@"stopped"];
    NSString *uninstalled = [data stringByAppendingPathComponent:@"uninstalled"];
    must([fm createDirectoryAtPath:data withIntermediateDirectories:YES attributes:nil error:nil], "mkdir data");

    // Sentinel as a symlink to an external file: write must refuse without modifying target; clear removes only symlink.
    NSString *outside = [root stringByAppendingPathComponent:@"outside.txt"];
    must([@"preserve-me" writeToFile:outside atomically:YES encoding:NSUTF8StringEncoding error:nil], "write outside");
    must([fm createSymbolicLinkAtPath:stopped withDestinationPath:outside error:nil], "symlink stopped -> outside");
    check(local_stopped_write(data) != nil, "write refuses symlink sentinel");
    check([[NSString stringWithContentsOfFile:outside encoding:NSUTF8StringEncoding error:nil] isEqualToString:@"preserve-me"],
          "symlink sentinel target unchanged on write");
    check(local_stopped_clear(data) == nil, "clear removes symlink sentinel itself");
    check(![fm fileExistsAtPath:stopped], "symlink sentinel removed");
    check([[NSString stringWithContentsOfFile:outside encoding:NSUTF8StringEncoding error:nil] isEqualToString:@"preserve-me"],
          "symlink sentinel target preserved on clear");

    // Sentinel as a directory: write and clear must fail without deleting it or its contents.
    NSString *keep = [stopped stringByAppendingPathComponent:@"keep"];
    must([fm createDirectoryAtPath:stopped withIntermediateDirectories:YES attributes:nil error:nil], "mkdir stopped");
    must([@"keep" writeToFile:keep atomically:YES encoding:NSUTF8StringEncoding error:nil], "write keep");
    check(local_stopped_write(data) != nil, "write refuses directory sentinel");
    check(local_stopped_clear(data) != nil, "clear refuses directory sentinel");
    check([fm fileExistsAtPath:keep], "clear preserves directory sentinel contents");
    check(local_open(data, nil) != nil, "open fails when sentinel dir cannot be cleared");
    check([fm fileExistsAtPath:keep], "open preserves directory sentinel contents");
    must([fm removeItemAtPath:stopped error:nil], "cleanup stopped dir");

    // Read-only <data> directory: write returns an error instead of swallowing it (non-root only).
    if (geteuid() != 0) {
      NSString *ro = [root stringByAppendingPathComponent:@"readonly"];
      must([fm createDirectoryAtPath:ro withIntermediateDirectories:YES attributes:nil error:nil], "mkdir ro");
      must(chmod(ro.fileSystemRepresentation, 0500) == 0, "chmod ro 0500");
      check(local_stopped_write(ro) != nil, "write fails on read-only data dir");
      check(![fm fileExistsAtPath:[ro stringByAppendingPathComponent:@"stopped"]], "read-only write created no sentinel");
      must(chmod(ro.fileSystemRepresentation, 0700) == 0, "chmod ro 0700");
    }

    // noService: stop must not write stopped.
    reset_launchctl(stopped, nil);
    run_act(@"stop");
    check([local_failed isEqualToString:@"noService"], "stop without service/pid fails noService");
    check(![fm fileExistsAtPath:stopped], "noService stop does not write stopped");

    // Manual station (pid != 0, no plist): byHand does not clear; stop writes empty stopped BEFORE SIGTERM.
    int probe_fd = -1;
    pid_t child = spawn_signal_probe(stopped.fileSystemRepresentation, &probe_fd);
    write_station_json(data, child);
    check(local_stopped_write(data) == nil, "seed stopped before manual start");
    run_act(@"start");
    check([local_failed isEqualToString:@"byHand"], "manual start fails byHand");
    check([fm fileExistsAtPath:stopped], "manual byHand start preserves stopped");
    check(local_stopped_clear(data) == nil, "clear before manual stop");

    run_act(@"stop");
    check(local_failed == nil, "manual stop succeeds");
    check(is_empty_file(stopped), "manual stop writes empty stopped");
    char saw = 0;
    ssize_t rn = read(probe_fd, &saw, 1);
    close(probe_fd);
    check(rn == 1 && saw == 'Y', "manual stop wrote empty sentinel before SIGTERM");
    int status = 0;
    pid_t reaped = waitpid(child, &status, 0);
    check(reaped == child && WIFEXITED(status) && WEXITSTATUS(status) == 0, "manual probe exited cleanly after SIGTERM");
    [fm removeItemAtPath:[data stringByAppendingPathComponent:@"run/station.json"] error:nil];

    // open without service clears stopped even when no carried station exists.
    NSString *open_err = local_open(data, nil);
    check(open_err != nil, "open without carried station reports error");
    check(![fm fileExistsAtPath:stopped], "open without service clears stopped");

    // Service-managed station (plist present, pid == 0).
    NSString *agents = [root stringByAppendingPathComponent:@"Library/LaunchAgents"];
    must([fm createDirectoryAtPath:agents withIntermediateDirectories:YES attributes:nil error:nil], "mkdir LaunchAgents");
    must([@"plist" writeToFile:[agents stringByAppendingPathComponent:@"build.monoid.station.plist"]
                    atomically:YES
                      encoding:NSUTF8StringEncoding
                         error:nil],
         "write plist");

    // stop aborts without calling launchctl when stopped sentinel cannot be written.
    must([fm createDirectoryAtPath:stopped withIntermediateDirectories:YES attributes:nil error:nil], "mkdir stopped for act");
    reset_launchctl(stopped, nil);
    run_act(@"stop");
    check(local_failed != nil, "service stop fails when sentinel is directory");
    check(launchctl_calls.count == 0, "service stop skips launchctl on sentinel write error");
    reset_launchctl(stopped, nil);
    run_act(@"start");
    check(local_failed != nil, "service start fails when sentinel is directory");
    check(launchctl_calls.count == 0, "service start skips launchctl on sentinel clear error");
    must([fm removeItemAtPath:stopped error:nil], "cleanup stopped dir for act");

    // stop writes empty stopped BEFORE disable/bootout are invoked.
    reset_launchctl(stopped, nil);
    run_act(@"stop");
    check(local_failed == nil, "service stop succeeds");
    check([launchctl_calls isEqualToArray:(@[ @"disable", @"bootout" ])], "service stop calls disable then bootout");
    check([launchctl_saw_stopped isEqualToArray:(@[ @YES, @YES ])], "service stop writes stopped before launchctl");
    check(is_empty_file(stopped), "service stop leaves empty stopped");

    // start removes stopped and uninstalled BEFORE enable/kickstart.
    must([fm createFileAtPath:uninstalled contents:[NSData data] attributes:nil], "create uninstalled");
    reset_launchctl(stopped, nil);
    run_act(@"start");
    check(local_failed == nil, "service start succeeds");
    check([launchctl_calls isEqualToArray:(@[ @"enable", @"kickstart" ])], "service start calls enable then kickstart");
    check([launchctl_saw_stopped isEqualToArray:(@[ @NO, @NO ])], "service start clears stopped before launchctl");
    check(![fm fileExistsAtPath:stopped] && ![fm fileExistsAtPath:uninstalled], "service start clears both sentinels");

    // restart removes existing stopped before enable/kickstart.
    must([fm createFileAtPath:stopped contents:[@"stale" dataUsingEncoding:NSUTF8StringEncoding] attributes:nil], "create stale");
    reset_launchctl(stopped, nil);
    run_act(@"restart");
    check(local_failed == nil, "service restart succeeds");
    check([launchctl_calls isEqualToArray:(@[ @"enable", @"kickstart" ])], "service restart calls enable then kickstart");
    check([launchctl_saw_stopped isEqualToArray:(@[ @NO, @NO ])], "service restart clears stopped before launchctl");
    check(![fm fileExistsAtPath:stopped], "service restart leaves stopped gone");

    // stop truncates a non-empty stopped file to empty.
    must([fm createFileAtPath:stopped contents:[@"stale" dataUsingEncoding:NSUTF8StringEncoding] attributes:nil], "create stale2");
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
