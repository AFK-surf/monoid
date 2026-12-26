/* setup_lang.h: LANGID -> language, and the words' format safety (host test: cc -std=c11 -Ipion/app/native). */
#include <stdio.h>
#include <wchar.h>

#include "setup_lang.h"

static int failed;
#define CHECK(c) do { if (!(c)) { fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); failed = 1; } } while (0)

static void lang(unsigned short id, enum setup_lang want) {
  if (setup_lang_of(id) != want) {
    fprintf(stderr, "FAIL LANGID 0x%04X -> %d, want %d\n", id, (int)setup_lang_of(id), (int)want);
    failed = 1;
  }
}

int main(void) {
  lang(0x0804, SETUP_ZH); lang(0x1004, SETUP_ZH); lang(0x0004, SETUP_ZH);
  lang(0x0404, SETUP_ZH_TW); lang(0x0C04, SETUP_ZH_TW); lang(0x1404, SETUP_ZH_TW); lang(0x7C04, SETUP_ZH_TW);
  lang(0x0411, SETUP_JA); lang(0x0412, SETUP_KO);
  lang(0x7804, SETUP_ZH); lang(0x0011, SETUP_JA); lang(0x0012, SETUP_KO);
  CHECK(setup_text((enum setup_lang)99, SETUP_TITLE) == setup_text(SETUP_EN, SETUP_TITLE));
  CHECK(setup_text((enum setup_lang)-1, SETUP_FAILED) == setup_text(SETUP_EN, SETUP_FAILED));
  CHECK(setup_text(SETUP_EN, (enum setup_text)99) != NULL);
  lang(0x0409, SETUP_EN); lang(0x0809, SETUP_EN); lang(0x040C, SETUP_EN); lang(0x0000, SETUP_EN);

  static const int want_ls[SETUP_TEXTS] = {1, 1, 0, 0, 0, 1};
  for (int l = 0; l < SETUP_LANGS; l++) {
    for (int t = 0; t < SETUP_TEXTS; t++) {
      const wchar_t *s = setup_text((enum setup_lang)l, (enum setup_text)t);
      CHECK(s != NULL);
      if (!s) continue;
      CHECK(s[0] != 0);
      int ls = 0, other = 0;
      for (const wchar_t *p = s; *p; p++) {
        if (*p != L'%') continue;
        if (p[1] == L'l' && p[2] == L's') { ls++; p += 2; } else other++;
      }
      if (ls != want_ls[t] || other) fprintf(stderr, "FAIL lang %d text %d: %%ls=%d other %%=%d\n", l, t, ls, other);
      CHECK(ls == want_ls[t]);
      CHECK(other == 0);
      /* setup.c formats into SETUP_DIALOG_BUF wide characters (Windows: UTF-16 units, wchar_t is UTF-32 here);
         "%ls" (3 wide) becomes an app_name of SETUP_APP_NAME_MAX */
      int units = 0;
      for (const wchar_t *p = s; *p; p++) {
        unsigned long cp = (unsigned long)*p;
        units += (cp > 0xFFFFul) ? 2 : 1;
      }
      int n = units + (ls == 1 ? SETUP_APP_NAME_MAX - 3 : 0);
      CHECK(n > 0 && n <= SETUP_DIALOG_BUF - 1);
    }
  }
  if (!failed) puts("setup_lang_test: ok");
  return failed;
}
