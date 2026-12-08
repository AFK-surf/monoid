// macOS startup prompt to move the app bundle into `/Applications` (or `~/Applications` when
// `/Applications` is not writable) when launched from Downloads, Desktop, a mounted volume, or
// Gatekeeper App Translocation. Mirrors the classic LetsMove flow hardened for modern macOS:
// resolves App Translocation via Security.framework, copies with `/usr/bin/ditto` into a same-volume
// staging path, strips `com.apple.quarantine`, atomically replaces an existing non-running copy
// (moving the old copy and writable source to Trash), relaunches after the old PID exits, and exits
// cleanly before the core or main window starts.
//
// Define `SF_MOVE_APPS_PURE` in unit tests (`stillfail_move_applications_mac_test.m`) to compile all
// decision, localization, quarantine-stripping, and filesystem install logic without showing UI.
#import <Foundation/Foundation.h>
#include <TargetConditionals.h>

#if !TARGET_OS_IPHONE

#import <AppKit/AppKit.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/param.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/xattr.h>
#include <unistd.h>

extern char **environ;

static NSString *const kSFMoveSuppressKey = @"SFMoveToApplicationsSuppress";

@interface SFMoveCopy : NSObject
@property(nonatomic, copy) NSString *title;
@property(nonatomic, copy) NSString *message;
@property(nonatomic, copy) NSString *moveButton;
@property(nonatomic, copy) NSString *skipButton;
@property(nonatomic, copy) NSString *suppressButton;
@property(nonatomic, copy) NSString *errTitle;
@property(nonatomic, copy) NSString *errRunning;
@property(nonatomic, copy) NSString *errGeneric;
@end

@implementation SFMoveCopy
@end

static NSString *sf_move_canonical_path(NSString *path) {
  if (path.length == 0) return @"";
  NSString *std = path.stringByResolvingSymlinksInPath.stringByStandardizingPath;
  char resolved[PATH_MAX];
  if (std.length > 0 && realpath(std.fileSystemRepresentation, resolved) != NULL) {
    std = [NSFileManager.defaultManager stringWithFileSystemRepresentation:resolved
                                                                    length:strlen(resolved)];
  }
  while (std.length > 1 && [std hasSuffix:@"/"]) {
    std = [std substringToIndex:std.length - 1];
  }
  return std;
}

static NSString *sf_move_resolve_translocated_path(NSString *bundlePath, BOOL *outWasTranslocated) {
  if (outWasTranslocated) *outWasTranslocated = NO;
  if (bundlePath.length == 0) return @"";

  static Boolean (*is_translocated)(CFURLRef, bool *, CFErrorRef *);
  static CFURLRef (*original_of)(CFURLRef, CFErrorRef *);
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    void *sec = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY);
    if (!sec) return;
    is_translocated = dlsym(sec, "SecTranslocateIsTranslocatedURL");
    original_of = dlsym(sec, "SecTranslocateCreateOriginalPathForURL");
  });

  NSURL *url = [NSURL fileURLWithPath:bundlePath];
  NSURL *resolved = url;
  bool moved = false;
  if (is_translocated && original_of && is_translocated((__bridge CFURLRef)url, &moved, NULL) && moved) {
    if (outWasTranslocated) *outWasTranslocated = YES;
    CFURLRef orig = original_of((__bridge CFURLRef)url, NULL);
    if (orig != NULL) {
      resolved = (NSURL *)CFBridgingRelease(orig);
    }
  }
  return sf_move_canonical_path(resolved.path ?: bundlePath);
}

static BOOL sf_move_path_is_in_dir(NSString *path, NSString *dir) {
  NSString *p = sf_move_canonical_path(path);
  NSString *d = sf_move_canonical_path(dir);
  if (p.length == 0 || d.length == 0) return NO;
  if ([p isEqualToString:d]) return YES;
  if ([d isEqualToString:@"/"]) return [p hasPrefix:@"/"];
  NSString *prefix = [d stringByAppendingString:@"/"];
  return [p hasPrefix:prefix];
}

static BOOL sf_move_is_in_applications_dir(NSString *resolvedPath, NSArray<NSString *> *appDirs) {
  for (NSString *dir in appDirs) {
    if (sf_move_path_is_in_dir(resolvedPath, dir)) {
      return YES;
    }
  }
  return NO;
}

static BOOL sf_move_is_dev_build_path(NSString *resolvedPath) {
  if (resolvedPath.length == 0) return YES;
  NSArray<NSString *> *markers = @[
    @"/DerivedData/",
    @"/pion/app/out/",
    @"/apps/mbui/out/",
    @"/Contents/Developer/",
  ];
  for (NSString *m in markers) {
    if ([resolvedPath rangeOfString:m].location != NSNotFound) {
      return YES;
    }
  }
  return NO;
}

static BOOL sf_move_is_bundle_path(NSString *path) {
  if (path.length == 0) return NO;
  return [[path.pathExtension lowercaseString] isEqualToString:@"app"];
}

static BOOL sf_move_should_skip_env(const char *(*get_env)(const char *)) {
  if (!get_env) return NO;
  const char *opt_out = get_env("MBUI_NO_MOVE_PROMPT");
  if (opt_out && *opt_out && strcmp(opt_out, "0") != 0) return YES;

  // Automation, CI, offscreen rendering, latency, E2E, and updater-trial launches must never block on modal UI.
  static const char *const kSkipVars[] = {
    "MBUI_PROBE",
    "MBUI_FILM",
    "MBUI_SCRIPT",
    "MBUI_RECORD",
    "MBUI_LATENCY",
    "MBUI_WINDOW",
    "MBUI_TEST_FPS",
    "MBUI_A11Y_SELFCHECK",
    "MBUI_CORE_TRACE",
    "MBUI_CORE_DATA",
    "MBUI_AUTH_DRY",
    "MBUI_HEADLESS",
    "MBUI_DRIVE",
    "MBUI_DRIVE_B64",
    "STILLFAIL_UPDATER_NONCE",
    "CI",
    "GITHUB_ACTIONS",
  };
  for (size_t i = 0; i < sizeof(kSkipVars) / sizeof(kSkipVars[0]); i++) {
    const char *v = get_env(kSkipVars[i]);
    if (v && *v) return YES;
  }
  return NO;
}

static NSString *sf_move_canonical_bundle_name(NSString *cfBundleName, NSString *sourcePath) {
  NSString *base = nil;
  if (cfBundleName.length > 0 &&
      [cfBundleName rangeOfString:@"/"].location == NSNotFound &&
      ![cfBundleName isEqualToString:@"."] &&
      ![cfBundleName isEqualToString:@".."]) {
    base = cfBundleName;
    if (![[base.pathExtension lowercaseString] isEqualToString:@"app"]) {
      base = [base stringByAppendingString:@".app"];
    }
  }
  if (base.length == 0) {
    base = sourcePath.lastPathComponent;
  }
  return base;
}

static NSString *sf_move_pick_destination_dir(
    NSString *systemAppsDir,
    NSString *userAppsDir,
    BOOL *outIsUserApps) {
  if (outIsUserApps) *outIsUserApps = NO;
  if (systemAppsDir.length > 0 &&
      access(systemAppsDir.fileSystemRepresentation, W_OK | X_OK) == 0) {
    return sf_move_canonical_path(systemAppsDir);
  }
  if (userAppsDir.length > 0) {
    if (access(userAppsDir.fileSystemRepresentation, W_OK | X_OK) == 0) {
      if (outIsUserApps) *outIsUserApps = YES;
      return sf_move_canonical_path(userAppsDir);
    }
    NSString *parent = userAppsDir.stringByDeletingLastPathComponent;
    if (parent.length > 0 && access(parent.fileSystemRepresentation, W_OK | X_OK) == 0) {
      if (outIsUserApps) *outIsUserApps = YES;
      return [sf_move_canonical_path(parent) stringByAppendingPathComponent:userAppsDir.lastPathComponent];
    }
  }
  return nil;
}

static NSString *sf_move_lang_code(NSString *locale) {
  NSString *l = [locale.lowercaseString stringByReplacingOccurrencesOfString:@"_" withString:@"-"];
  if (l.length == 0) return @"en";
  if ([l hasPrefix:@"zh"]) {
    if ([l containsString:@"hant"] || [l containsString:@"-tw"] || [l containsString:@"-hk"] ||
        [l containsString:@"-mo"]) {
      return @"zh-Hant";
    }
    return @"zh-Hans";
  }
  if ([l hasPrefix:@"ja"]) return @"ja";
  if ([l hasPrefix:@"ko"]) return @"ko";
  return @"en";
}

static SFMoveCopy *sf_move_copy_for_locale(
    NSString *locale,
    NSString *appName,
    BOOL replacingExisting,
    BOOL usingUserApps) {
  NSString *name = appName.length > 0 ? appName : @"Monoid";
  NSString *lang = sf_move_lang_code(locale);
  SFMoveCopy *c = [SFMoveCopy new];

  if ([lang isEqualToString:@"zh-Hans"]) {
    c.title = usingUserApps
        ? [NSString stringWithFormat:@"将 %@ 移到你的应用程序文件夹？", name]
        : [NSString stringWithFormat:@"将 %@ 移到应用程序文件夹？", name];
    if (replacingExisting) {
      c.message = usingUserApps
          ? [NSString stringWithFormat:@"~/Applications 中已存在 %@，继续操作会将其替换为当前版本。", name]
          : [NSString stringWithFormat:@"“应用程序”文件夹中已存在 %@，继续操作会将其替换为当前版本。", name];
    } else {
      c.message = usingUserApps
          ? @"当前账户无法写入系统“应用程序”文件夹，将移至“~/Applications”，便于从访达和聚焦打开并确保自动更新正常运行。"
          : @"这样可以从访达和聚焦直接打开，并确保应用内自动更新正常运行。";
    }
    c.moveButton = @"移到应用程序文件夹";
    c.skipButton = @"暂不移动";
    c.suppressButton = @"不再提示";
    c.errTitle = [NSString stringWithFormat:@"无法移动 %@", name];
    c.errRunning = usingUserApps
        ? [NSString stringWithFormat:@"~/Applications 中的 %@ 正在运行，请先退出后再试。", name]
        : [NSString stringWithFormat:@"“应用程序”文件夹中的 %@ 正在运行，请先退出后再试。", name];
    c.errGeneric = [NSString stringWithFormat:@"无法将 %@ 移到应用程序文件夹，你可以手动将其拖入“应用程序”。", name];
    return c;
  }

  if ([lang isEqualToString:@"zh-Hant"]) {
    c.title = usingUserApps
        ? [NSString stringWithFormat:@"將 %@ 移到你的應用程式資料夾？", name]
        : [NSString stringWithFormat:@"將 %@ 移到應用程式資料夾？", name];
    if (replacingExisting) {
      c.message = usingUserApps
          ? [NSString stringWithFormat:@"~/Applications 中已存在 %@，繼續操作會將其取代為目前版本。", name]
          : [NSString stringWithFormat:@"「應用程式」資料夾中已存在 %@，繼續操作會將其取代為目前版本。", name];
    } else {
      c.message = usingUserApps
          ? @"目前帳號無法寫入系統「應用程式」資料夾，將移至「~/Applications」，以便從 Finder 和 Spotlight 開啟並確保自動更新正常運作。"
          : @"這樣可以從 Finder 和 Spotlight 直接開啟，並確保 App 內自動更新正常運作。";
    }
    c.moveButton = @"移到應用程式資料夾";
    c.skipButton = @"暫不移動";
    c.suppressButton = @"不再提示";
    c.errTitle = [NSString stringWithFormat:@"無法移動 %@", name];
    c.errRunning = usingUserApps
        ? [NSString stringWithFormat:@"~/Applications 中的 %@ 正在執行，請先結束後再試。", name]
        : [NSString stringWithFormat:@"「應用程式」資料夾中的 %@ 正在執行，請先結束後再試。", name];
    c.errGeneric = [NSString stringWithFormat:@"無法將 %@ 移到應用程式資料夾，你可以手動將其拖入「應用程式」。", name];
    return c;
  }

  if ([lang isEqualToString:@"ja"]) {
    c.title = [NSString stringWithFormat:@"「%@」をアプリケーションフォルダに移動しますか？", name];
    if (replacingExisting) {
      c.message = [NSString stringWithFormat:@"アプリケーションフォルダにはすでに「%@」が存在します。移動すると現在のバージョンで置き換えられます。", name];
    } else {
      c.message = usingUserApps
          ? @"システムのアプリケーションフォルダに書き込めないため、~/Applications に移動します。Finder や Spotlight から開け、アプリ内アップデートも正常に動作します。"
          : @"Finder や Spotlight からすぐに開けるようになり、アプリ内アップデートも正常に動作します。";
    }
    c.moveButton = @"アプリケーションに移動";
    c.skipButton = @"移動しない";
    c.suppressButton = @"次回から表示しない";
    c.errTitle = [NSString stringWithFormat:@"「%@」を移動できませんでした", name];
    c.errRunning = usingUserApps
        ? [NSString stringWithFormat:@"~/Applications の「%@」が実行中です。終了してからもう一度お試しください。", name]
        : [NSString stringWithFormat:@"アプリケーションフォルダの「%@」が実行中です。終了してからもう一度お試しください。", name];
    c.errGeneric = [NSString stringWithFormat:@"「%@」をアプリケーションフォルダに移動できませんでした。手動でドラッグして移動してください。", name];
    return c;
  }

  if ([lang isEqualToString:@"ko"]) {
    c.title = [NSString stringWithFormat:@"‘%@’을(를) 응용 프로그램 폴더로 이동할까요?", name];
    if (replacingExisting) {
      c.message = [NSString stringWithFormat:@"응용 프로그램 폴더에 이미 ‘%@’이(가) 있습니다. 이동하면 현재 버전으로 바꿉니다.", name];
    } else {
      c.message = usingUserApps
          ? @"시스템 응용 프로그램 폴더에 쓸 수 없어 ~/Applications로 이동합니다. Finder 및 Spotlight에서 바로 열 수 있으며 자동 업데이트도 정상적으로 작동합니다."
          : @"Finder 및 Spotlight에서 바로 열 수 있으며 앱 내 자동 업데이트도 정상적으로 작동합니다.";
    }
    c.moveButton = @"응용 프로그램으로 이동";
    c.skipButton = @"이동하지 않음";
    c.suppressButton = @"다시 묻지 않기";
    c.errTitle = [NSString stringWithFormat:@"‘%@’을(를) 이동할 수 없습니다", name];
    c.errRunning = usingUserApps
        ? [NSString stringWithFormat:@"~/Applications의 ‘%@’이(가) 실행 중입니다. 종료한 뒤 다시 시도하세요.", name]
        : [NSString stringWithFormat:@"응용 프로그램 폴더의 ‘%@’이(가) 실행 중입니다. 종료한 뒤 다시 시도하세요.", name];
    c.errGeneric = [NSString stringWithFormat:@"‘%@’을(를) 응용 프로그램 폴더로 이동하지 못했습니다. 직접 드래그하여 이동해 주세요.", name];
    return c;
  }

  // English (default)
  c.title = usingUserApps
      ? [NSString stringWithFormat:@"Move \"%@\" to your Applications folder?", name]
      : [NSString stringWithFormat:@"Move \"%@\" to the Applications folder?", name];
  if (replacingExisting) {
    c.message = usingUserApps
        ? [NSString stringWithFormat:@"\"%@\" already exists in ~/Applications. Moving it will replace the existing version.", name]
        : [NSString stringWithFormat:@"\"%@\" already exists in the Applications folder. Moving it will replace the existing version.", name];
  } else {
    c.message = usingUserApps
        ? @"The system Applications folder is not writable. Moving to ~/Applications lets you open it from Finder and Spotlight and allows automatic updates to work properly."
        : @"This lets you open it from Finder and Spotlight and allows automatic updates to work properly.";
  }
  c.moveButton = @"Move to Applications";
  c.skipButton = @"Do Not Move";
  c.suppressButton = @"Do not ask again";
  c.errTitle = [NSString stringWithFormat:@"Could not move \"%@\"", name];
  c.errRunning = usingUserApps
      ? [NSString stringWithFormat:@"\"%@\" is currently running from ~/Applications. Quit it and try again.", name]
      : [NSString stringWithFormat:@"\"%@\" is currently running from the Applications folder. Quit it and try again.", name];
  c.errGeneric = [NSString stringWithFormat:@"Could not move \"%@\" to the Applications folder. You can drag it there manually in Finder.", name];
  return c;
}

static BOOL sf_move_entry_exists(NSString *path) {
  if (path.length == 0) return NO;
  struct stat st;
  return lstat(path.fileSystemRepresentation, &st) == 0;
}

static BOOL sf_move_is_on_read_only_volume(NSString *path) {
  if (path.length == 0) return YES;
  struct statfs st;
  if (statfs(path.fileSystemRepresentation, &st) != 0) return YES;
  return (st.f_flags & MNT_RDONLY) != 0;
}

static void sf_move_strip_quarantine_tree(const char *path) {
  if (!path || !*path) return;
  (void)removexattr(path, "com.apple.quarantine", XATTR_NOFOLLOW);
  struct stat st;
  if (lstat(path, &st) != 0 || !S_ISDIR(st.st_mode)) return;
  DIR *d = opendir(path);
  if (!d) return;
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    size_t plen = strlen(path);
    size_t nlen = strlen(ent->d_name);
    char *child = (char *)malloc(plen + nlen + 2);
    if (!child) continue;
    memcpy(child, path, plen);
    child[plen] = '/';
    memcpy(child + plen + 1, ent->d_name, nlen + 1);
    sf_move_strip_quarantine_tree(child);
    free(child);
  }
  closedir(d);
}

static BOOL sf_move_copy_bundle_ditto(NSString *srcPath, NSString *dstPath, NSString **outErr) {
  NSTask *task = [[NSTask alloc] init];
  task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/ditto"];
  task.arguments = @[ @"--", srcPath, dstPath ];
  NSPipe *errPipe = [NSPipe pipe];
  task.standardError = errPipe;
  task.standardOutput = [NSFileHandle fileHandleWithNullDevice];

  NSError *launchErr = nil;
  if (![task launchAndReturnError:&launchErr]) {
    if (outErr) *outErr = launchErr.localizedDescription ?: @"failed to launch ditto";
    return NO;
  }
  [errPipe.fileHandleForWriting closeFile];
  NSData *errData = [errPipe.fileHandleForReading readDataToEndOfFile];
  [task waitUntilExit];
  if (task.terminationStatus != 0) {
    NSString *msg = [[NSString alloc] initWithData:errData encoding:NSUTF8StringEncoding];
    if (outErr) {
      *outErr = msg.length > 0 ? [msg stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
                               : [NSString stringWithFormat:@"ditto exited with status %d", task.terminationStatus];
    }
    return NO;
  }
  return YES;
}

static BOOL sf_move_install_bundle(
    NSString *sourcePath,
    NSString *destDir,
    NSString *bundleName,
    BOOL sourceReadOnly,
    BOOL trashSource,
    NSString **outDestPath,
    NSString **outErr) {
  if (outDestPath) *outDestPath = nil;
  if (outErr) *outErr = nil;

  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *src = sf_move_canonical_path(sourcePath);
  if (!sf_move_is_bundle_path(src) ||
      ![fm fileExistsAtPath:[src stringByAppendingPathComponent:@"Contents/Info.plist"]]) {
    if (outErr) *outErr = @"source is not a valid .app bundle";
    return NO;
  }
  if (destDir.length == 0 || bundleName.length == 0) {
    if (outErr) *outErr = @"destination path is empty";
    return NO;
  }

  NSError *dirErr = nil;
  if (![fm createDirectoryAtPath:destDir withIntermediateDirectories:YES attributes:nil error:&dirErr]) {
    if (outErr) *outErr = dirErr.localizedDescription ?: @"cannot create Applications directory";
    return NO;
  }

  NSString *canonDestDir = sf_move_canonical_path(destDir);
  NSString *destPath = [canonDestDir stringByAppendingPathComponent:bundleName];
  if ([src isEqualToString:destPath]) {
    if (outDestPath) *outDestPath = destPath;
    return YES;
  }

  NSString *token = [NSString stringWithFormat:@"%d-%@", (int)getpid(), NSUUID.UUID.UUIDString];
  NSString *stagingPath =
      [canonDestDir stringByAppendingPathComponent:[NSString stringWithFormat:@".%@.install-%@", bundleName, token]];
  NSString *backupPath =
      [canonDestDir stringByAppendingPathComponent:[NSString stringWithFormat:@".%@.old-%@", bundleName, token]];

  // Copy into a hidden sibling on the destination volume so the final rename is atomic.
  if (!sf_move_copy_bundle_ditto(src, stagingPath, outErr)) {
    [fm removeItemAtPath:stagingPath error:nil];
    return NO;
  }
  sf_move_strip_quarantine_tree(stagingPath.fileSystemRepresentation);

  if (![fm fileExistsAtPath:[stagingPath stringByAppendingPathComponent:@"Contents/Info.plist"]]) {
    [fm removeItemAtPath:stagingPath error:nil];
    if (outErr) *outErr = @"copied bundle is incomplete";
    return NO;
  }

  BOOL hadExisting = sf_move_entry_exists(destPath);
  if (hadExisting) {
    if (rename(destPath.fileSystemRepresentation, backupPath.fileSystemRepresentation) != 0) {
      int e = errno;
      [fm removeItemAtPath:stagingPath error:nil];
      if (outErr) *outErr = [NSString stringWithFormat:@"cannot move existing app aside: %s", strerror(e)];
      return NO;
    }
  }

  if (rename(stagingPath.fileSystemRepresentation, destPath.fileSystemRepresentation) != 0) {
    int e = errno;
    if (hadExisting) {
      (void)rename(backupPath.fileSystemRepresentation, destPath.fileSystemRepresentation);
    }
    [fm removeItemAtPath:stagingPath error:nil];
    if (outErr) *outErr = [NSString stringWithFormat:@"cannot place app in Applications: %s", strerror(e)];
    return NO;
  }

  // Touch the bundle directory so Finder and LaunchServices refresh metadata.
  (void)utimes(destPath.fileSystemRepresentation, NULL);

  if (hadExisting) {
    NSURL *backupURL = [NSURL fileURLWithPath:backupPath];
    if (![fm trashItemAtURL:backupURL resultingItemURL:nil error:nil]) {
      [fm removeItemAtPath:backupPath error:nil];
    }
  }

  if (trashSource && !sourceReadOnly && ![src isEqualToString:destPath]) {
    NSURL *srcURL = [NSURL fileURLWithPath:src];
    (void)[fm trashItemAtURL:srcURL resultingItemURL:nil error:nil];
  }

  if (outDestPath) *outDestPath = destPath;
  return YES;
}

#ifndef SF_MOVE_APPS_PURE

static BOOL sf_move_is_running_at_path(NSString *bundleId, NSString *destPath) {
  if (bundleId.length == 0 || destPath.length == 0) return NO;
  NSString *canonDest = sf_move_canonical_path(destPath);
  pid_t selfPid = getpid();
  NSArray<NSRunningApplication *> *apps =
      [NSRunningApplication runningApplicationsWithBundleIdentifier:bundleId];
  for (NSRunningApplication *app in apps) {
    if (app.processIdentifier == selfPid || app.terminated) continue;
    NSString *appPath = app.bundleURL.path;
    if (appPath.length > 0 && [sf_move_canonical_path(appPath) isEqualToString:canonDest]) {
      return YES;
    }
  }
  return NO;
}

static void sf_move_activate_app(void) {
  if (@available(macOS 14.0, *)) {
    [NSApp activate];
  } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [NSApp activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
  }
}

static BOOL sf_move_relaunch_after_exit(NSString *destPath) {
  if (destPath.length == 0) return NO;
  char pidBuf[32];
  snprintf(pidBuf, sizeof(pidBuf), "%d", (int)getpid());
  // Wait briefly for the current PID to exit so macOS does not show a duplicate Dock icon,
  // then launch the newly installed bundle via LaunchServices (`open`). Paths are passed as
  // positional arguments (`$1`, `$2`), never interpolated into shell syntax.
  const char *script =
      "p=\"$1\"; d=\"$2\"; i=0; "
      "while /bin/kill -0 \"$p\" 2>/dev/null && [ \"$i\" -lt 100 ]; do /bin/sleep 0.05; i=$((i + 1)); done; "
      "exec /usr/bin/open \"$d\"";
  char *const argv[] = {
    "/bin/sh",
    "-c",
    (char *)script,
    "_",
    pidBuf,
    (char *)destPath.fileSystemRepresentation,
    NULL,
  };
  pid_t child = 0;
  int rc = posix_spawn(&child, "/bin/sh", NULL, NULL, argv, environ);
  return rc == 0;
}

static void sf_move_show_error_alert(NSString *title, NSString *message) {
  NSAlert *err = [[NSAlert alloc] init];
  err.alertStyle = NSAlertStyleWarning;
  err.messageText = title ?: @"Move failed";
  err.informativeText = message ?: @"";
  NSImage *icon = NSApp.applicationIconImage;
  if (icon != nil) err.icon = icon;
  sf_move_activate_app();
  [err runModal];
}

static const char *sf_move_getenv(const char *name) { return getenv(name); }

void stillfail_host_mac_maybe_move_to_applications(void) {
  @autoreleasepool {
    if (sf_move_should_skip_env(sf_move_getenv)) return;

    NSBundle *bundle = NSBundle.mainBundle;
    NSString *bundlePath = bundle.bundlePath;
    if (!sf_move_is_bundle_path(bundlePath)) return;
    if (![NSFileManager.defaultManager
            fileExistsAtPath:[bundlePath stringByAppendingPathComponent:@"Contents/Info.plist"]]) {
      return;
    }
    if ([[bundle objectForInfoDictionaryKey:@"LSUIElement"] boolValue]) return;

    BOOL wasTranslocated = NO;
    NSString *originalPath = sf_move_resolve_translocated_path(bundlePath, &wasTranslocated);
    if (!sf_move_is_bundle_path(originalPath)) return;

    // Never pester developers running local build outputs.
    if (sf_move_is_dev_build_path(originalPath)) return;

    // Already inside /Applications, ~/Applications, /System/Applications, or /Network/Applications.
    NSArray<NSString *> *appDirs =
        NSSearchPathForDirectoriesInDomains(NSApplicationDirectory, NSAllDomainsMask, YES);
    if (sf_move_is_in_applications_dir(originalPath, appDirs)) return;

    NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
    if ([defaults boolForKey:kSFMoveSuppressKey]) return;

    NSString *systemApps =
        NSSearchPathForDirectoriesInDomains(NSApplicationDirectory, NSLocalDomainMask, YES).firstObject
        ?: @"/Applications";
    NSString *userApps =
        NSSearchPathForDirectoriesInDomains(NSApplicationDirectory, NSUserDomainMask, YES).firstObject;
    BOOL usingUserApps = NO;
    NSString *destDir = sf_move_pick_destination_dir(systemApps, userApps, &usingUserApps);
    if (destDir.length == 0) return;

    NSString *cfBundleName = [bundle.infoDictionary objectForKey:@"CFBundleName"];
    NSString *bundleName = sf_move_canonical_bundle_name(
        [cfBundleName isKindOfClass:NSString.class] ? cfBundleName : nil,
        originalPath);
    NSString *destPath = [destDir stringByAppendingPathComponent:bundleName];
    BOOL replacingExisting = sf_move_entry_exists(destPath);

    id rawDisplay = [bundle objectForInfoDictionaryKey:@"CFBundleDisplayName"]
        ?: [bundle objectForInfoDictionaryKey:@"CFBundleName"];
    NSString *appName = [rawDisplay isKindOfClass:NSString.class] && [(NSString *)rawDisplay length] > 0
        ? (NSString *)rawDisplay
        : [bundleName stringByDeletingPathExtension];

    const char *envLocale = getenv("MBUI_LOCALE");
    NSString *locale = (envLocale && *envLocale) ? @(envLocale) : NSLocale.preferredLanguages.firstObject;
    SFMoveCopy *copy = sf_move_copy_for_locale(locale, appName, replacingExisting, usingUserApps);

    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];

    NSAlert *alert = [[NSAlert alloc] init];
    alert.alertStyle = NSAlertStyleInformational;
    alert.messageText = copy.title;
    alert.informativeText = copy.message;
    NSImage *icon = NSApp.applicationIconImage;
    if (icon != nil) {
      alert.icon = icon;
    }
    NSButton *moveBtn = [alert addButtonWithTitle:copy.moveButton];
    moveBtn.keyEquivalent = @"\r";
    NSButton *skipBtn = [alert addButtonWithTitle:copy.skipButton];
    skipBtn.keyEquivalent = @"\033";
    alert.showsSuppressionButton = YES;
    alert.suppressionButton.title = copy.suppressButton;

    sf_move_activate_app();
    NSModalResponse response = [alert runModal];

    if (response != NSAlertFirstButtonReturn) {
      if (alert.suppressionButton.state == NSControlStateValueOn) {
        [defaults setBool:YES forKey:kSFMoveSuppressKey];
        [defaults synchronize];
      }
      return;
    }

    NSString *bundleId = bundle.bundleIdentifier;
    if (sf_move_is_running_at_path(bundleId, destPath)) {
      sf_move_show_error_alert(copy.errTitle, copy.errRunning);
      return;
    }

    // Copy from the original on-disk bundle when it exists (so we can also trash the Downloads copy);
    // fall back to the active bundlePath if the original is unavailable.
    NSString *copySource = [NSFileManager.defaultManager fileExistsAtPath:originalPath]
        ? originalPath
        : bundlePath;
    BOOL sourceReadOnly = sf_move_is_on_read_only_volume(copySource);
    BOOL trashSource = !sourceReadOnly && [copySource isEqualToString:originalPath];

    NSString *installedPath = nil;
    NSString *installErr = nil;
    if (!sf_move_install_bundle(copySource, destDir, bundleName, sourceReadOnly, trashSource, &installedPath, &installErr)) {
      fprintf(stderr, "stillfail_move_applications_mac: install failed: %s\n",
              installErr ? installErr.UTF8String : "unknown error");
      sf_move_show_error_alert(copy.errTitle, copy.errGeneric);
      return;
    }

    if (sf_move_relaunch_after_exit(installedPath)) {
      _exit(0);
    }
    fprintf(stderr, "stillfail_move_applications_mac: relaunch failed for %s\n",
            installedPath.UTF8String);
  }
}

#endif // !SF_MOVE_APPS_PURE

#endif // !TARGET_OS_IPHONE
