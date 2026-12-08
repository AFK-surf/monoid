// Unit tests for macOS "Move to Applications" decision logic, 5-language copy, quarantine stripping,
// and atomic bundle installation/replacement.
// Run on macOS (and in pipeline.yml `check-mac`):
//   clang -fobjc-arc -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-function -fsanitize=address,undefined \
//     -framework Foundation -framework AppKit \
//     pion/app/packages/stillfail_host/native/stillfail_move_applications_mac_test.m -o /tmp/move_apps_test
//   /tmp/move_apps_test
#define SF_MOVE_APPS_PURE
#include "stillfail_move_applications_mac.m"
#include <stdio.h>

static int bad = 0;

static void check(int cond, const char *what) {
  if (!cond) {
    printf("stillfail_move_applications_mac_test: FAIL: %s\n", what);
    bad++;
  }
}

static void check_eq(NSString *got, NSString *want, const char *what) {
  if ((got == nil && want == nil) || (got != nil && want != nil && [got isEqualToString:want])) return;
  printf("stillfail_move_applications_mac_test: FAIL: %s\n  got : %s\n  want: %s\n", what,
         got ? got.UTF8String : "(null)", want ? want.UTF8String : "(null)");
  bad++;
}

static void check_contains(NSString *haystack, NSString *needle, const char *what) {
  if (haystack && [haystack rangeOfString:needle].location != NSNotFound) return;
  printf("stillfail_move_applications_mac_test: FAIL: %s\n  missing : %s\n  in      : %s\n", what,
         needle.UTF8String, haystack ? haystack.UTF8String : "(null)");
  bad++;
}

static NSDictionary<NSString *, NSString *> *g_fake_env = nil;
static const char *fake_getenv(const char *name) {
  if (!name || !g_fake_env) return NULL;
  NSString *v = g_fake_env[@(name)];
  return v ? v.UTF8String : NULL;
}

static void test_path_checks(void) {
  NSArray<NSString *> *appDirs = @[
    @"/Applications",
    @"/Users/alice/Applications",
    @"/System/Applications",
  ];
  check(sf_move_is_in_applications_dir(@"/Applications/Monoid.app", appDirs), "in /Applications");
  check(sf_move_is_in_applications_dir(@"/Applications/Tools/Monoid.app", appDirs), "nested in /Applications");
  check(sf_move_is_in_applications_dir(@"/Users/alice/Applications/Monoid.app", appDirs), "in ~/Applications");
  check(!sf_move_is_in_applications_dir(@"/ApplicationsExtra/Monoid.app", appDirs), "sibling prefix is not /Applications");
  check(!sf_move_is_in_applications_dir(@"/Users/alice/Downloads/Monoid.app", appDirs), "Downloads not in Applications");
  check(!sf_move_is_in_applications_dir(@"/Users/alice/Desktop/Monoid.app", appDirs), "Desktop not in Applications");

  check(sf_move_is_dev_build_path(@"/Users/dev/Library/Developer/Xcode/DerivedData/App/Monoid.app"), "DerivedData skipped");
  check(sf_move_is_dev_build_path(@"/Users/dev/monoid/pion/app/out/mac/monoid.app"), "pion/app/out skipped");
  check(sf_move_is_dev_build_path(@"/Users/dev/monoid/apps/mbui/out/mac/still.fail.app"), "apps/mbui/out skipped");
  check(!sf_move_is_dev_build_path(@"/Users/alice/Downloads/monoid.app"), "Downloads not dev build");
  check(!sf_move_is_dev_build_path(@"/Volumes/Monoid/Monoid.app"), "Volumes not dev build");

  check(sf_move_is_bundle_path(@"/Users/alice/Downloads/monoid.app"), ".app is bundle");
  check(sf_move_is_bundle_path(@"/Users/alice/Downloads/Monoid.APP"), ".APP is bundle");
  check(!sf_move_is_bundle_path(@"/Users/alice/Downloads/stillfail"), "bare binary is not bundle");
  check(!sf_move_is_bundle_path(@""), "empty path is not bundle");
}

static void test_env_skip(void) {
  g_fake_env = @{};
  check(!sf_move_should_skip_env(fake_getenv), "empty env does not skip");

  g_fake_env = @{@"MBUI_NO_MOVE_PROMPT" : @"0"};
  check(!sf_move_should_skip_env(fake_getenv), "MBUI_NO_MOVE_PROMPT=0 does not skip");

  g_fake_env = @{@"MBUI_NO_MOVE_PROMPT" : @"1"};
  check(sf_move_should_skip_env(fake_getenv), "MBUI_NO_MOVE_PROMPT=1 skips");

  NSArray<NSString *> *vars = @[
    @"MBUI_PROBE", @"MBUI_FILM", @"MBUI_SCRIPT", @"MBUI_RECORD", @"MBUI_LATENCY",
    @"MBUI_WINDOW", @"MBUI_TEST_FPS", @"MBUI_A11Y_SELFCHECK", @"MBUI_CORE_TRACE",
    @"MBUI_CORE_DATA", @"MBUI_AUTH_DRY", @"MBUI_HEADLESS", @"MBUI_DRIVE", @"MBUI_DRIVE_B64", @"STILLFAIL_UPDATER_NONCE",
    @"CI", @"GITHUB_ACTIONS",
  ];
  for (NSString *k in vars) {
    g_fake_env = @{k : @"1"};
    check(sf_move_should_skip_env(fake_getenv), k.UTF8String);
  }
  g_fake_env = nil;
}

static void test_bundle_name_normalization(void) {
  check_eq(sf_move_canonical_bundle_name(@"monoid", @"/Users/a/Downloads/monoid 2.app"),
           @"monoid.app", "duplicate download normalizes to CFBundleName.app");
  check_eq(sf_move_canonical_bundle_name(@"still.fail", @"/Users/a/Downloads/still.fail 3.app"),
           @"still.fail.app", "still.fail keeps dot in name");
  check_eq(sf_move_canonical_bundle_name(@"monoid.zone", @"/Users/a/Downloads/monoid.zone 2.app"),
           @"monoid.zone.app", "monoid.zone keeps dot in name");
  check_eq(sf_move_canonical_bundle_name(@"Monoid.app", @"/Users/a/Downloads/x.app"),
           @"Monoid.app", "already ending in .app does not double suffix");
  check_eq(sf_move_canonical_bundle_name(@"bad/name", @"/Users/a/Downloads/Monoid.app"),
           @"Monoid.app", "slash in CFBundleName rejected");
  check_eq(sf_move_canonical_bundle_name(nil, @"/Users/a/Downloads/youdid.wtf.app"),
           @"youdid.wtf.app", "nil CFBundleName falls back to source filename");
}

static void test_localization(void) {
  check_eq(sf_move_lang_code(@"zh-Hans-CN"), @"zh-Hans", "zh-Hans-CN");
  check_eq(sf_move_lang_code(@"zh_CN"), @"zh-Hans", "zh_CN");
  check_eq(sf_move_lang_code(@"zh-Hant-TW"), @"zh-Hant", "zh-Hant-TW");
  check_eq(sf_move_lang_code(@"zh_HK"), @"zh-Hant", "zh_HK");
  check_eq(sf_move_lang_code(@"ja-JP"), @"ja", "ja-JP");
  check_eq(sf_move_lang_code(@"ko-KR"), @"ko", "ko-KR");
  check_eq(sf_move_lang_code(@"en-US"), @"en", "en-US");
  check_eq(sf_move_lang_code(@"fr-FR"), @"en", "fallback to en");

  NSArray<NSString *> *locales = @[ @"zh-CN", @"zh-TW", @"en-US", @"ja-JP", @"ko-KR" ];
  for (NSString *loc in locales) {
    SFMoveCopy *c1 = sf_move_copy_for_locale(loc, @"Monoid", NO, NO);
    check_contains(c1.title, @"Monoid", "title includes app name");
    check(c1.message.length > 10, "non-empty message");
    check(c1.moveButton.length > 0 && c1.skipButton.length > 0 && c1.suppressButton.length > 0, "buttons non-empty");
    check(c1.errTitle.length > 0 && c1.errRunning.length > 0 && c1.errGeneric.length > 0, "errors non-empty");

    SFMoveCopy *c2 = sf_move_copy_for_locale(loc, @"Monoid", YES, NO);
    check(![c2.message isEqualToString:c1.message], "replace message differs from fresh message");
    check_contains(c2.message, @"Monoid", "replace message includes app name");
    SFMoveCopy *c3 = sf_move_copy_for_locale(loc, @"Monoid", NO, YES);
    check_contains(c3.message, @"~/Applications", "userApps message names ~/Applications");
    check_contains(c3.errRunning, @"~/Applications", "userApps errRunning names ~/Applications");
  }
}

static void make_fake_bundle(NSString *bundlePath, NSString *version) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *contents = [bundlePath stringByAppendingPathComponent:@"Contents"];
  NSString *macos = [contents stringByAppendingPathComponent:@"MacOS"];
  NSString *fw = [contents stringByAppendingPathComponent:@"Frameworks/Demo.framework/Versions/A"];
  [fm createDirectoryAtPath:macos withIntermediateDirectories:YES attributes:nil error:nil];
  [fm createDirectoryAtPath:fw withIntermediateDirectories:YES attributes:nil error:nil];
  NSString *plist = [NSString stringWithFormat:
      @"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
       "<plist version=\"1.0\"><dict><key>CFBundleVersion</key><string>%@</string></dict></plist>\n", version];
  [plist writeToFile:[contents stringByAppendingPathComponent:@"Info.plist"]
          atomically:YES encoding:NSUTF8StringEncoding error:nil];
  [@"#!/bin/sh\nexit 0\n" writeToFile:[macos stringByAppendingPathComponent:@"monoid"]
                           atomically:YES encoding:NSUTF8StringEncoding error:nil];
  [fm createSymbolicLinkAtPath:[contents stringByAppendingPathComponent:@"Frameworks/Demo.framework/Versions/Current"]
           withDestinationPath:@"A" error:nil];
}

static void test_destination_and_install_e2e(void) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *tmp = [NSTemporaryDirectory()
      stringByAppendingPathComponent:[NSString stringWithFormat:@"sf-move-test-%@", NSUUID.UUID.UUIDString]];
  [fm createDirectoryAtPath:tmp withIntermediateDirectories:YES attributes:nil error:nil];

  // Destination picker: writable system dir wins; read-only system dir falls back to userApps.
  NSString *sysDir = [tmp stringByAppendingPathComponent:@"SysApps"];
  NSString *usrHome = [tmp stringByAppendingPathComponent:@"UserHome"];
  NSString *usrDir = [usrHome stringByAppendingPathComponent:@"Applications"];
  [fm createDirectoryAtPath:sysDir withIntermediateDirectories:YES attributes:nil error:nil];
  [fm createDirectoryAtPath:usrHome withIntermediateDirectories:YES attributes:nil error:nil];

  BOOL isUser = YES;
  NSString *picked = sf_move_pick_destination_dir(sysDir, usrDir, &isUser);
  check(!isUser && [picked isEqualToString:sf_move_canonical_path(sysDir)], "picks writable system Apps");

  chmod(sysDir.fileSystemRepresentation, 0555);
  picked = sf_move_pick_destination_dir(sysDir, usrDir, &isUser);
  check(isUser && [picked hasSuffix:@"/Applications"], "falls back to ~/Applications when system Apps read-only");
  chmod(sysDir.fileSystemRepresentation, 0755);

  // Fresh install from Downloads/monoid 2.app with quarantine xattr and symlink.
  NSString *downloads = [tmp stringByAppendingPathComponent:@"Downloads"];
  NSString *srcApp = [downloads stringByAppendingPathComponent:@"monoid 2.app"];
  make_fake_bundle(srcApp, @"100");
  const char *qval = "0081;65550000;Safari;";
  setxattr(srcApp.fileSystemRepresentation, "com.apple.quarantine", qval, strlen(qval), 0, XATTR_NOFOLLOW);
  NSString *srcExe = [srcApp stringByAppendingPathComponent:@"Contents/MacOS/monoid"];
  setxattr(srcExe.fileSystemRepresentation, "com.apple.quarantine", qval, strlen(qval), 0, XATTR_NOFOLLOW);

  NSString *destPath = nil;
  NSString *err = nil;
  BOOL ok = sf_move_install_bundle(srcApp, sysDir, @"monoid.app", NO, NO, &destPath, &err);
  check(ok, "fresh install succeeds");
  check_eq(destPath, [sf_move_canonical_path(sysDir) stringByAppendingPathComponent:@"monoid.app"], "installed path");
  check([fm fileExistsAtPath:[destPath stringByAppendingPathComponent:@"Contents/Info.plist"]], "Info.plist copied");
  NSString *dstLink = [destPath stringByAppendingPathComponent:@"Contents/Frameworks/Demo.framework/Versions/Current"];
  check_eq([fm destinationOfSymbolicLinkAtPath:dstLink error:nil], @"A", "symlink preserved by ditto");

  // Verify com.apple.quarantine stripped from root and nested executable.
  ssize_t qRoot = getxattr(destPath.fileSystemRepresentation, "com.apple.quarantine", NULL, 0, 0, XATTR_NOFOLLOW);
  NSString *dstExe = [destPath stringByAppendingPathComponent:@"Contents/MacOS/monoid"];
  ssize_t qExe = getxattr(dstExe.fileSystemRepresentation, "com.apple.quarantine", NULL, 0, 0, XATTR_NOFOLLOW);
  check(qRoot < 0 && errno == ENOATTR, "quarantine stripped from bundle root");
  check(qExe < 0 && errno == ENOATTR, "quarantine stripped from nested executable");

  // Replace existing v100 with v200 atomically.
  NSString *srcApp2 = [downloads stringByAppendingPathComponent:@"monoid-new.app"];
  make_fake_bundle(srcApp2, @"200");
  ok = sf_move_install_bundle(srcApp2, sysDir, @"monoid.app", YES, YES, &destPath, &err);
  check(ok, "replace install succeeds");
  NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:[destPath stringByAppendingPathComponent:@"Contents/Info.plist"]];
  check_eq(info[@"CFBundleVersion"], @"200", "replaced bundle has version 200");
  check([fm fileExistsAtPath:srcApp2], "sourceReadOnly=YES keeps source untouched");

  // Verify no leftover hidden staging/backup dirs in destDir.
  NSArray<NSString *> *entries = [fm contentsOfDirectoryAtPath:sysDir error:nil];
  check(entries.count == 1 && [entries.firstObject isEqualToString:@"monoid.app"], "no leftover staging or backup dirs");

  // Invalid source leaves existing destination intact.
  NSString *badSrc = [downloads stringByAppendingPathComponent:@"broken.app"];
  [fm createDirectoryAtPath:badSrc withIntermediateDirectories:YES attributes:nil error:nil];
  ok = sf_move_install_bundle(badSrc, sysDir, @"monoid.app", NO, NO, &destPath, &err);
  check(!ok && err.length > 0, "invalid source rejected");
  info = [NSDictionary dictionaryWithContentsOfFile:
      [[sf_move_canonical_path(sysDir) stringByAppendingPathComponent:@"monoid.app"]
          stringByAppendingPathComponent:@"Contents/Info.plist"]];
  check_eq(info[@"CFBundleVersion"], @"200", "existing destination untouched after failed install");

  // Replacing a broken symlink at destination succeeds cleanly.
  NSString *brokenDest = [sf_move_canonical_path(sysDir) stringByAppendingPathComponent:@"broken-dest.app"];
  check(symlink("/nonexistent/target/broken-dest.app", brokenDest.fileSystemRepresentation) == 0, "create broken symlink");
  check(sf_move_entry_exists(brokenDest) && ![fm fileExistsAtPath:brokenDest], "lstat detects broken symlink");
  ok = sf_move_install_bundle(srcApp2, sysDir, @"broken-dest.app", YES, NO, &destPath, &err);
  check(ok, "broken symlink replaced cleanly");
  check_eq(destPath, brokenDest, "broken symlink destPath matches");
  check([fm fileExistsAtPath:[brokenDest stringByAppendingPathComponent:@"Contents/Info.plist"]], "replaced broken symlink has Info.plist");

  [fm removeItemAtPath:tmp error:nil];
}

int main(void) {
  @autoreleasepool {
    test_path_checks();
    test_env_skip();
    test_bundle_name_normalization();
    test_localization();
    test_destination_and_install_e2e();
    if (!bad) printf("stillfail_move_applications_mac_test: ok\n");
    return bad ? 1 : 0;
  }
}
