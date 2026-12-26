/* The words of the Windows installer's dialogs (pion/app/windows/setup.c), in five languages.
   Pure C with no windows.h, so the host test (setup_lang_test.c) builds it with cc. Saved as UTF-8
   without a BOM: win.sh builds setup.c with -utf-8. INSTALLING and REMOVE_ASK take one %ls (the app name),
   STATION_LEFT one (its command). */
#ifndef SETUP_LANG_H
#define SETUP_LANG_H

#include <wchar.h>

/* setup.c formats those three into SETUP_DIALOG_BUF wide characters; its app_name holds SETUP_APP_NAME_MAX. */
#define SETUP_DIALOG_BUF 384
#define SETUP_APP_NAME_MAX 127

enum setup_lang { SETUP_EN, SETUP_ZH, SETUP_ZH_TW, SETUP_JA, SETUP_KO, SETUP_LANGS };
enum setup_text { SETUP_INSTALLING, SETUP_REMOVE_ASK, SETUP_DAMAGED, SETUP_FAILED, SETUP_TITLE, SETUP_STATION_LEFT, SETUP_TEXTS };

/* A LANGID's language (winnt.h: primary = low 10 bits, sub = high 6). Chinese: Traditional for Taiwan 0x01,
   Hong Kong 0x03, Macao 0x05 and neutral zh-Hant 0x1F (LANG_CHINESE_TRADITIONAL 0x7C04); Simplified otherwise. */
static inline enum setup_lang setup_lang_of(unsigned short id) {
  unsigned primary = id & 0x3FFu, sub = id >> 10;
  if (primary == 0x04u) return (sub == 0x01u || sub == 0x03u || sub == 0x05u || sub == 0x1Fu) ? SETUP_ZH_TW : SETUP_ZH;
  if (primary == 0x11u) return SETUP_JA;
  if (primary == 0x12u) return SETUP_KO;
  return SETUP_EN;
}

static const wchar_t *const setup_words[SETUP_LANGS][SETUP_TEXTS] = {
    {L"Installing %ls…", L"Remove %ls from this PC? Your chats and settings are kept.",
     L"This installer is damaged: download it again.", L"It could not be installed: see the log in the temporary folder.",
     L"Setup",
     L"The app was removed, but the station on this PC was not changed and still runs: it was installed as administrator. To remove it too, open PowerShell as administrator, then run %ls uninstall."},
    {L"正在安装 %ls…", L"要从这台电脑上移除 %ls 吗？你的对话和设置会留着。", L"这个安装程序已损坏，请重新下载。",
     L"没能装好，详情见临时文件夹里的安装记录。", L"安装程序",
     L"应用已移除，但这台电脑上的 Station 没有改动，还在运行：它是用管理员身份安装的。要一起移除，请用管理员身份打开 PowerShell，运行 %ls uninstall。"},
    {L"正在安裝 %ls…", L"要從這台電腦移除 %ls 嗎？你的對話和設定會保留。", L"這個安裝程式已損毀，請重新下載。",
     L"無法完成安裝，詳情請見暫存資料夾中的安裝記錄。", L"安裝程式",
     L"應用程式已移除，但這台電腦上的 Station 沒有變動，仍在執行：它是以系統管理員身分安裝的。要一併移除，請以系統管理員身分開啟 PowerShell，執行 %ls uninstall。"},
    {L"%ls をインストールしています…", L"この PC から %ls を削除しますか？チャットと設定は保持されます。",
     L"このインストーラーは破損しています。もう一度ダウンロードしてください。",
     L"インストールできませんでした。詳細は一時フォルダーのログを確認してください。", L"セットアップ",
     L"アプリは削除しましたが、この PC の Station は変更されておらず、まだ動作しています。管理者としてインストールされているためです。これも削除するには、管理者として PowerShell を開き、%ls uninstall を実行してください。"},
    {L"%ls 설치 중…", L"이 PC에서 %ls을(를) 제거하시겠습니까? 대화와 설정은 유지됩니다.",
     L"이 설치 프로그램이 손상되었습니다. 다시 다운로드하세요.", L"설치하지 못했습니다. 임시 폴더의 로그를 확인하세요.", L"설치",
     L"앱은 제거했지만 이 PC의 Station은 변경되지 않았고 아직 실행 중입니다. 관리자 권한으로 설치되었기 때문입니다. 함께 제거하려면 관리자 권한으로 PowerShell을 열고 %ls uninstall을 실행하세요."},
};

static inline const wchar_t *setup_text(enum setup_lang l, enum setup_text t) {
  if ((int)l < 0 || (int)l >= SETUP_LANGS) l = SETUP_EN;
  if ((int)t < 0 || (int)t >= SETUP_TEXTS) t = SETUP_TITLE;
  return setup_words[l][t];
}

#endif
