// Desktop-only macOS secret storage (exact core_secure_apple.m Keychain format),
// helper binary discovery, private temp auth import file, URL open, and worker spawn.
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <TargetConditionals.h>
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#if !TARGET_OS_IPHONE

extern void pion_enter_mt(void);
extern void pion_skydive_worker_entry(void);

typedef void (*pion_skydive_post_fn)(
    const char *channel,
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen);

static pthread_mutex_t g_cfg_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_kc_lock = PTHREAD_MUTEX_INITIALIZER;
static char *g_data_dir = NULL;
static pion_skydive_post_fn g_post_fn = NULL;

void pion_skydive_set_data_dir(const char *dir) {
  pthread_mutex_lock(&g_cfg_lock);
  free(g_data_dir);
  g_data_dir = (dir && *dir) ? strdup(dir) : NULL;
  pthread_mutex_unlock(&g_cfg_lock);
}

void pion_skydive_set_post_fn(pion_skydive_post_fn fn) {
  pthread_mutex_lock(&g_cfg_lock);
  g_post_fn = fn;
  pthread_mutex_unlock(&g_cfg_lock);
}

void pion_skydive_post(const char *channel, const char *json, size_t len) {
  pthread_mutex_lock(&g_cfg_lock);
  pion_skydive_post_fn fn = g_post_fn;
  pthread_mutex_unlock(&g_cfg_lock);
  if (fn) {
    fn(channel, json, len, NULL, 0);
  }
}

void pion_skydive_post_ev(const char *json, int64_t len) {
  if (!json || len <= 0) {
    return;
  }
  pion_skydive_post("skydive.ev", json, (size_t)len);
}

void pion_skydive_free(void *p) {
  free(p);
}

void pion_skydive_wipe_free(void *p, int64_t len) {
  if (!p) {
    return;
  }
  if (len > 0) {
    volatile uint8_t *b = (volatile uint8_t *)p;
    for (int64_t i = 0; i < len; i++) {
      b[i] = 0;
    }
  }
  free(p);
}

static NSString *sd_data_dir_ns(void) {
  pthread_mutex_lock(&g_cfg_lock);
  NSString *configured = g_data_dir ? [NSString stringWithUTF8String:g_data_dir] : nil;
  pthread_mutex_unlock(&g_cfg_lock);
  if (configured.length > 0) {
    return configured;
  }
  const char *env = getenv("STILLFAIL_CORE_DATA");
  if (env && *env) {
    return [NSString stringWithUTF8String:env];
  }
  NSURL *support = [NSFileManager.defaultManager
      URLsForDirectory:NSApplicationSupportDirectory
             inDomains:NSUserDomainMask]
                       .firstObject;
  NSString *app = NSBundle.mainBundle.bundleIdentifier ?: @"fail.still.mbui";
  NSString *electron = @{@"fail.still.desktop" : @"still.fail", @"fail.still.desktop.beta" : @"youdid.wtf"}[app];
  return [[support.path stringByAppendingPathComponent:electron ?: app]
      stringByAppendingPathComponent:@"core"];
}

static NSString *sd_secure_dir(void) {
  return [sd_data_dir_ns() stringByAppendingPathComponent:@"secure"];
}

static BOOL sd_keys_in_files(void) {
  const char *v = getenv("STILLFAIL_KEYS_IN_FILES");
  return v && *v && strcmp(v, "0") != 0;
}

static NSString *sd_unprivate(NSString *path) {
  return [path hasPrefix:@"/private/"] ? [path substringFromIndex:8] : path;
}

static NSString *sd_dir_named(NSString *sdir) {
  NSString *home = sd_unprivate(NSHomeDirectory());
  NSString *dir = sd_unprivate(sdir);
  return [dir hasPrefix:[home stringByAppendingString:@"/"]]
             ? [@"~" stringByAppendingString:[dir substringFromIndex:home.length]]
             : dir;
}

static NSString *sd_secure_path(NSString *sdir, NSString *key, NSString *suffix) {
  NSMutableString *hex = [NSMutableString string];
  NSData *k = [key dataUsingEncoding:NSUTF8StringEncoding];
  const uint8_t *b = (const uint8_t *)k.bytes;
  for (NSUInteger i = 0; i < k.length; i++) {
    [hex appendFormat:@"%02x", b[i]];
  }
  [hex appendString:suffix];
  return [sdir stringByAppendingPathComponent:hex];
}

static BOOL sd_write_private(NSString *sdir, NSString *path, NSData *data) {
  NSFileManager *fm = [NSFileManager defaultManager];
  if (![fm createDirectoryAtPath:sdir withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions : @0700} error:nil]) {
    return NO;
  }
  if (![data writeToFile:path options:NSDataWritingAtomic error:nil]) {
    return NO;
  }
  return [fm setAttributes:@{NSFilePosixPermissions : @0600} ofItemAtPath:path error:nil];
}

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static OSStatus sd_kc_quiet(OSStatus (^call)(void)) {
  pthread_mutex_lock(&g_kc_lock);
  Boolean was = true;
  OSStatus st = SecKeychainGetUserInteractionAllowed(&was);
  if (st == errSecSuccess) {
    st = SecKeychainSetUserInteractionAllowed(false);
  }
  if (st == errSecSuccess) {
    st = call();
    SecKeychainSetUserInteractionAllowed(was);
  }
  pthread_mutex_unlock(&g_kc_lock);
  return st;
}

static NSMutableDictionary *sd_kc_query(NSString *sdir, NSString *key) {
  NSString *account = [NSString stringWithFormat:@"%@\n%@", sd_dir_named(sdir), key];
  return [@{
    (id)kSecClass : (id)kSecClassGenericPassword,
    (id)kSecAttrService : @"fail.still.mbui.core",
    (id)kSecAttrAccount : account,
    (id)kSecUseAuthenticationUI : (id)kSecUseAuthenticationUIFail,
  } mutableCopy];
}
#pragma clang diagnostic pop

static BOOL sd_bad_key(const char *k, int64_t len) {
  if (!k || len <= 0) {
    return YES;
  }
  for (int64_t i = 0; i < len; i++) {
    if (k[i] == 0 || k[i] == '\n' || k[i] == '\r') {
      return YES;
    }
  }
  return NO;
}

// status: 1 found (returns malloc'd copy of length *out_len), 0 none, -1 error
void *pion_skydive_secret_get(const char *key_p, int64_t key_len, int64_t *out_len, int32_t *out_status) {
  if (out_len) *out_len = 0;
  if (out_status) *out_status = -1;
  if (sd_bad_key(key_p, key_len)) {
    return NULL;
  }
  @autoreleasepool {
    NSString *key = [[NSString alloc] initWithBytes:key_p length:(NSUInteger)key_len encoding:NSUTF8StringEncoding];
    if (!key) return NULL;
    NSString *sdir = sd_secure_dir();
    if (sd_keys_in_files()) {
      NSError *err = nil;
      NSData *d = [NSData dataWithContentsOfFile:sd_secure_path(sdir, key, @"") options:0 error:&err];
      if (!d) {
        if ([err.domain isEqualToString:NSCocoaErrorDomain] && err.code == NSFileReadNoSuchFileError) {
          if (out_status) *out_status = 0;
        }
        return NULL;
      }
      void *buf = malloc(d.length ? d.length : 1);
      if (!buf) return NULL;
      if (d.length) memcpy(buf, d.bytes, d.length);
      if (out_len) *out_len = (int64_t)d.length;
      if (out_status) *out_status = 1;
      return buf;
    }
    struct stat st_del;
    if (stat(sd_secure_path(sdir, key, @".deleted").fileSystemRepresentation, &st_del) == 0) {
      if (out_status) *out_status = 0;
      return NULL;
    }
    NSMutableDictionary *q = sd_kc_query(sdir, key);
    q[(id)kSecReturnData] = @YES;
    q[(id)kSecMatchLimit] = (id)kSecMatchLimitOne;
    __block CFTypeRef out = NULL;
    OSStatus st = sd_kc_quiet(^{
      return SecItemCopyMatching((__bridge CFDictionaryRef)q, &out);
    });
    if (st == errSecItemNotFound) {
      if (out_status) *out_status = 0;
      return NULL;
    }
    if (st != errSecSuccess || !out) {
      if (out) CFRelease(out);
      return NULL;
    }
    NSData *d = (__bridge_transfer NSData *)out;
    void *buf = malloc(d.length ? d.length : 1);
    if (!buf) return NULL;
    if (d.length) memcpy(buf, d.bytes, d.length);
    if (out_len) *out_len = (int64_t)d.length;
    if (out_status) *out_status = 1;
    return buf;
  }
}

int32_t pion_skydive_secret_set(const char *key_p, int64_t key_len, const uint8_t *val_p, int64_t val_len) {
  if (sd_bad_key(key_p, key_len) || val_len < 0) {
    return 0;
  }
  @autoreleasepool {
    NSString *key = [[NSString alloc] initWithBytes:key_p length:(NSUInteger)key_len encoding:NSUTF8StringEncoding];
    if (!key) return 0;
    NSData *val = [NSData dataWithBytes:(val_p && val_len > 0) ? val_p : (const uint8_t *)"" length:(NSUInteger)val_len];
    NSString *sdir = sd_secure_dir();
    BOOL ok = NO;
    if (sd_keys_in_files()) {
      ok = sd_write_private(sdir, sd_secure_path(sdir, key, @""), val);
    } else {
      NSDictionary *change = @{
        (id)kSecValueData : val,
        (id)kSecAttrAccessible : (id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      };
      OSStatus st = sd_kc_quiet(^{
        return SecItemUpdate((__bridge CFDictionaryRef)sd_kc_query(sdir, key), (__bridge CFDictionaryRef)change);
      });
      if (st == errSecItemNotFound) {
        NSMutableDictionary *q = sd_kc_query(sdir, key);
        [q addEntriesFromDictionary:change];
        st = sd_kc_quiet(^{
          return SecItemAdd((__bridge CFDictionaryRef)q, NULL);
        });
      }
      ok = (st == errSecSuccess);
    }
    if (ok) {
      [[NSFileManager defaultManager] removeItemAtPath:sd_secure_path(sdir, key, @".deleted") error:nil];
    }
    return ok ? 1 : 0;
  }
}

int32_t pion_skydive_secret_delete(const char *key_p, int64_t key_len) {
  if (sd_bad_key(key_p, key_len)) {
    return 0;
  }
  @autoreleasepool {
    NSString *key = [[NSString alloc] initWithBytes:key_p length:(NSUInteger)key_len encoding:NSUTF8StringEncoding];
    if (!key) return 0;
    NSString *sdir = sd_secure_dir();
    if (!sd_write_private(sdir, sd_secure_path(sdir, key, @".deleted"), [NSData data])) {
      return 0;
    }
    if (sd_keys_in_files()) {
      NSError *err = nil;
      if (![[NSFileManager defaultManager] removeItemAtPath:sd_secure_path(sdir, key, @"") error:&err]) {
        if (!([err.domain isEqualToString:NSCocoaErrorDomain] && err.code == NSFileNoSuchFileError)) {
          return 0;
        }
      }
      return 1;
    }
    OSStatus st = sd_kc_quiet(^{
      return SecItemDelete((__bridge CFDictionaryRef)sd_kc_query(sdir, key));
    });
    return (st == errSecSuccess || st == errSecItemNotFound) ? 1 : 0;
  }
}

static char *sd_dup_ns(NSString *s, int64_t *out_len) {
  if (!s || s.length == 0) {
    if (out_len) *out_len = 0;
    return NULL;
  }
  const char *u = s.fileSystemRepresentation;
  size_t n = strlen(u);
  char *out = (char *)malloc(n + 1);
  if (!out) return NULL;
  memcpy(out, u, n + 1);
  if (out_len) *out_len = (int64_t)n;
  return out;
}

void *pion_skydive_helper_path(int64_t *out_len) {
  @autoreleasepool {
    const char *env = getenv("MONOID_SKYDIVE_BIN");
    if (env && *env && access(env, X_OK) == 0) {
      return sd_dup_ns([NSString stringWithUTF8String:env], out_len);
    }
    NSString *candidate = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"Contents/Helpers/SkydiveHost"];
    if (access(candidate.fileSystemRepresentation, X_OK) == 0) {
      return sd_dup_ns(candidate, out_len);
    }
    if (out_len) *out_len = 0;
    return NULL;
  }
}

void *pion_skydive_log_dir(int64_t *out_len) {
  @autoreleasepool {
    NSString *dir = [sd_data_dir_ns() stringByAppendingPathComponent:@"skydive-logs"];
    [[NSFileManager defaultManager] createDirectoryAtPath:dir
                              withIntermediateDirectories:YES
                                               attributes:@{NSFilePosixPermissions : @0700}
                                                    error:nil];
    return sd_dup_ns(dir, out_len);
  }
}

void *pion_skydive_write_temp_auth(const uint8_t *data, int64_t len, int64_t *out_len) {
  if (out_len) *out_len = 0;
  if (!data || len <= 0) {
    return NULL;
  }
  @autoreleasepool {
    NSString *tmpl = [NSTemporaryDirectory() stringByAppendingPathComponent:@"skydive-auth.XXXXXX"];
    char *path = strdup(tmpl.fileSystemRepresentation);
    if (!path) return NULL;
    int fd = mkstemp(path);
    if (fd < 0) {
      free(path);
      return NULL;
    }
    (void)fchmod(fd, 0600);
    int64_t written = 0;
    while (written < len) {
      ssize_t w = write(fd, data + written, (size_t)(len - written));
      if (w <= 0) {
        close(fd);
        unlink(path);
        free(path);
        return NULL;
      }
      written += (int64_t)w;
    }
    close(fd);
    if (out_len) *out_len = (int64_t)strlen(path);
    return path;
  }
}

void pion_skydive_remove_file(const char *path, int64_t len) {
  if (!path || len <= 0) return;
  char *z = (char *)malloc((size_t)len + 1);
  if (!z) return;
  memcpy(z, path, (size_t)len);
  z[len] = 0;
  unlink(z);
  free(z);
}

int32_t pion_skydive_open_url(const char *url_p, int64_t len) {
  if (!url_p || len <= 0) return 0;
  @autoreleasepool {
    NSString *s = [[NSString alloc] initWithBytes:url_p length:(NSUInteger)len encoding:NSUTF8StringEncoding];
    if (!s || (![s hasPrefix:@"https://"] && ![s hasPrefix:@"http://"])) {
      return 0;
    }
    NSURL *url = [NSURL URLWithString:s];
    if (!url) return 0;
    dispatch_async(dispatch_get_main_queue(), ^{
      [[NSWorkspace sharedWorkspace] openURL:url];
    });
    return 1;
  }
}

static void *sd_worker_trampoline(void *arg) {
  (void)arg;
  pion_skydive_worker_entry();
  return NULL;
}

int32_t pion_skydive_spawn_worker(void) {
  pion_enter_mt();
  pthread_attr_t attr;
  if (pthread_attr_init(&attr) != 0) {
    return 0;
  }
  (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  (void)pthread_attr_setstacksize(&attr, 8u * 1024u * 1024u);
  pthread_t th;
  int rc = pthread_create(&th, &attr, sd_worker_trampoline, NULL);
  (void)pthread_attr_destroy(&attr);
  return rc == 0 ? 1 : 0;
}

#endif
