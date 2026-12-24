// station_with_app.h's unit tests:
//   cc -std=c11 -Wall -Wextra -Werror -I native native/station_with_app_test.c -o out/station_with_app_test && out/station_with_app_test
#include <stdio.h>
#include <string.h>
#include "station_with_app.h"

static int failed;

#define CHECK(c)                                                      \
  do {                                                                \
    if (!(c)) {                                                       \
      fprintf(stderr, "%s:%d: failed: %s\n", __FILE__, __LINE__, #c); \
      failed = 1;                                                     \
    }                                                                 \
  } while (0)

// station_is_installed_uninstaller with ENV's length (a function, not a macro: GCC's -Wnonnull sees a literal NULL
// reach strlen even in a branch it never takes)
static int check_installed_uninstaller(const char *path, const char *env, int flag) {
  return station_is_installed_uninstaller(path, env, env ? strlen(env) : 0, flag);
}

int main(void) {
  // 1. Directory equality & trailing slashes / case / slash direction
  CHECK(station_dirs_equal("C:\\Users\\pennl\\AppData\\Local\\Programs\\monoid", "c:/users/pennl/appdata/local/programs/monoid\\"));
  CHECK(!station_dirs_equal("C:\\Programs\\monoid", "C:\\Programs\\monoid-beta"));
  CHECK(!station_dirs_equal("", "C:\\Programs\\monoid"));

  // 2. UninstallString boundary check (fixes prefix collision bug: ...\monoid must NOT match ...\monoid-beta\...)
  CHECK(station_uninstall_cmd_in_dir("C:\\Programs\\monoid", "\"C:\\Programs\\monoid\\Uninstall monoid.exe\" --uninstall"));
  CHECK(station_uninstall_cmd_in_dir("C:\\Programs\\monoid\\", "\"c:\\programs\\monoid\\Uninstall monoid.exe\" --uninstall"));
  CHECK(!station_uninstall_cmd_in_dir("C:\\Programs\\monoid", "\"C:\\Programs\\monoid-beta\\Uninstall monoid.zone.exe\" --uninstall"));
  CHECK(!station_uninstall_cmd_in_dir("C:\\Programs\\stillfail", "\"C:\\Programs\\stillfail-beta\\Uninstall youdid.wtf.exe\" --uninstall"));

  // 3. Monoid cloud origin detection
  CHECK(station_origin_is_monoid("https://app.monoid.build"));
  CHECK(station_origin_is_monoid("https://app.monoid.build/"));
  CHECK(station_origin_is_monoid("https://app.monoid.zone:443/v1"));
  CHECK(station_origin_is_monoid("https://monoid.build"));
  CHECK(station_origin_is_monoid("https://MONOID.ZONE"));
  CHECK(!station_origin_is_monoid("https://app.still.fail"));
  CHECK(!station_origin_is_monoid("https://evilmonoid.build"));
  CHECK(!station_origin_is_monoid("https://monoid.build.evil.com"));
  CHECK(station_cloud_json_is_monoid("{\"origin\":\"https://app.monoid.build\",\"workspace\":\"ws1\"}"));
  CHECK(!station_cloud_json_is_monoid("{\"origin\":\"https://app.still.fail\",\"workspace\":\"ws1\"}"));
  CHECK(!station_cloud_json_is_monoid("{not json"));

  // 4. Uninstall still.fail / youdid.wtf decision table
  CHECK(station_with_app_should_uninstall("fail.still.desktop.beta", 0, 0, 0) == 1);
  CHECK(station_with_app_should_uninstall("fail.still.desktop", 1, 0, 0) == 0);
  CHECK(station_with_app_should_uninstall("fail.still.desktop.beta", 0, 1, 0) == 0);
  CHECK(station_with_app_should_uninstall("fail.still.desktop.beta", 0, 0, 1) == 0);
  CHECK(station_with_app_should_uninstall("fail.still.desktop", 0, 1, 1) == 0);

  // 5. Uninstall monoid / monoid.zone decision table (only touches .monoid; kept if other monoid exists)
  CHECK(station_with_app_should_uninstall("build.monoid.desktop.beta", 0, 0, 1) == 1);
  CHECK(station_with_app_should_uninstall("build.monoid.desktop.beta", 1, 0, 1) == 1);
  CHECK(station_with_app_should_uninstall("build.monoid.desktop.beta", 0, 1, 1) == 0);

  // 6. Preview app never uninstalls a station
  CHECK(station_with_app_should_uninstall("fail.still.mbui", 0, 0, 0) == 0);

  // 7. Legacy Electron/NSIS GUID Uninstall entries (DisplayName / UninstallString in custom dirs)
  CHECK(station_legacy_product_brand("still.fail", NULL) == 1);
  CHECK(station_legacy_product_brand("youdid.wtf", NULL) == 1);
  CHECK(station_legacy_product_brand("monoid", NULL) == 2);
  CHECK(station_legacy_product_brand("monoid.zone", NULL) == 2);
  CHECK(station_legacy_product_brand(NULL, "\"D:\\Apps\\Custom\\Uninstall monoid.zone.exe\" /currentuser") == 2);
  CHECK(station_legacy_product_brand(NULL, "\"D:\\Apps\\Custom\\Uninstall youdid.wtf.exe\" --uninstall") == 1);
  CHECK(station_legacy_product_brand("Visual Studio Code", "\"C:\\Program Files\\VSCode\\unins000.exe\"") == 0);

  // 8. setup.env values: CRLF, trailing spaces, missing, empty and too long
  {
    const char env[] = "APP_ID=fail.still.desktop\r\nAPP_NAME=still.fail  \r\nEXE=stillfail\r\n";
    char v[64];
    CHECK(station_env_value(env, sizeof env - 1, "APP_NAME", v, sizeof v) && strcmp(v, "still.fail") == 0);
    CHECK(station_env_value(env, sizeof env - 1, "EXE", v, sizeof v) && strcmp(v, "stillfail") == 0);
    CHECK(!station_env_value(env, sizeof env - 1, "APP", v, sizeof v));
    CHECK(!station_env_value(env, sizeof env - 1, "DIR", v, sizeof v));
    CHECK(!station_env_value("APP_NAME=\r\n", 11, "APP_NAME", v, sizeof v));
    CHECK(!station_env_value("APP_NAME=still.fail", 19, "APP_NAME", v, 10));  // 10 bytes cannot hold it whole
    CHECK(station_env_value("APP_NAME=still.fail", 19, "APP_NAME", v, 11) && strcmp(v, "still.fail") == 0);
    CHECK(station_env_value("APP_NAME=monoid", 15, "APP_NAME", v, sizeof v) && strcmp(v, "monoid") == 0);  // no newline
  }

  // 9. The installed uninstaller opened without --uninstall (double-click, /S) is told from a damaged installer
  {
#define ENV(name) "APP_ID=x\r\nAPP_NAME=" name "\r\nEXE=x\r\nDIR=x\r\n"
#define IS check_installed_uninstaller
    const char *sf = ENV("still.fail"), *mo = ENV("monoid"), *yd = ENV("youdid.wtf"), *mz = ENV("monoid.zone");
    CHECK(IS("C:\\Users\\lin\\AppData\\Local\\Programs\\stillfail\\Uninstall still.fail.exe", sf, 0));
    CHECK(IS("C:\\Users\\lin\\AppData\\Local\\Programs\\monoid\\Uninstall monoid.exe", mo, 0));
    CHECK(IS("C:\\Users\\lin\\AppData\\Local\\Programs\\stillfail-beta\\Uninstall youdid.wtf.exe", yd, 0));
    CHECK(IS("C:\\Users\\lin\\AppData\\Local\\Programs\\monoid-beta\\Uninstall monoid.zone.exe", mz, 0));
    CHECK(IS("c:/users/lin/appdata/local/programs/stillfail/UNINSTALL STILL.FAIL.EXE", sf, 0));
    CHECK(IS("D:/Apps/monoid\\uninstall Monoid.Exe", mo, 0));
    CHECK(IS("Uninstall still.fail.exe", "APP_NAME=still.fail", 0));
    // a damaged installer, even beside a setup.env
    CHECK(!IS("C:\\Users\\lin\\Downloads\\stillfail-0.1.16145-x64-win.exe", sf, 0));
    CHECK(!IS("C:\\Users\\lin\\Downloads\\still.fail.exe", sf, 0));
    // renamed to the uninstaller's name but beside no setup.env, or one without APP_NAME
    CHECK(!IS("C:\\Users\\lin\\Downloads\\Uninstall still.fail.exe", NULL, 0));
    CHECK(!IS("C:\\Users\\lin\\Downloads\\Uninstall still.fail.exe", "APP_ID=fail.still.desktop\r\nEXE=stillfail\r\n", 0));
    CHECK(!IS("C:\\Users\\lin\\Downloads\\Uninstall still.fail.exe", "APP_NAME=\r\n", 0));
    CHECK(!IS("C:\\Users\\lin\\Downloads\\Uninstall still.fail.exe", "", 0));
    // APP_NAME naming another app, or only a part of the name
    CHECK(!IS("C:\\Programs\\stillfail\\Uninstall still.fail.exe", mo, 0));
    CHECK(!IS("C:\\Programs\\monoid-beta\\Uninstall monoid.zone.exe", mo, 0));
    CHECK(!IS("C:\\Programs\\monoid\\Uninstall monoid.exe", mz, 0));
    CHECK(!IS("C:\\Programs\\monoid\\Uninstall monoid.exe.exe", mo, 0));
    CHECK(!IS("C:\\Programs\\monoid\\Uninstall monoid", mo, 0));
    CHECK(!IS("C:\\Programs\\monoid\\Uninstallmonoid.exe", mo, 0));
    CHECK(!IS("C:\\Programs\\monoid\\Uninstall .exe", "APP_NAME=", 0));
    CHECK(!IS("C:\\Programs\\monoid\\", mo, 0));
    CHECK(!IS(NULL, mo, 0));
    // an installing argument given (--updated, --force-run, /D=, --wait-pid, --pack, --raw)
    CHECK(!IS("C:\\Programs\\stillfail\\Uninstall still.fail.exe", sf, 1));
#undef IS
#undef ENV
  }

  if (!failed) puts("station_with_app: path boundaries, monoid origin, legacy metadata, cross-brand uninstall rules and the installed uninstaller");
  return failed;
}
