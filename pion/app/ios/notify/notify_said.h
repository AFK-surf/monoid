// What the iOS notification service extension says of a push (ios_notify.m), apart from UserNotifications so a Mac can
// test it (pion/app/scripts/ios-notify-test.m): the station's code said in the reader's language, as web/src/push-notice.ts
// says it in the service worker (the rule the client core's `push_notice_body` holds too, both to
// client/i18n/push-notice-vectors.json).
#import <Foundation/Foundation.h>

// A notification's words for a push of `kind` carrying `codeText` (the code's JSON), said from `words` (a language's, as
// sf_push_words_load reads them) as the product whose cloud is at `origin` says them (a line of at most 140 characters):
// nil where none can be said (not a block or failure, not a valid code of the words, nothing left). `lang` names the
// words' language and takes no part (the words say it).
NSString *sf_push_body(NSString *kind, NSString *codeText, NSDictionary *words, NSString *lang, NSString *origin);

// The words of `lang` (zh, zh-TW, en, ja or ko) in `dir`/<lang>.json (pion/app/scripts/gen-carried.mjs writes them): nil
// where the file is missing, not a JSON object, or lacks a wrapper (a block's, a failure's, a link's, a picture's or a
// file's words) as text that says something.
NSDictionary *sf_push_words_load(NSString *dir, NSString *lang);

// The catalog language a locale is read in (web/src/push-notice.ts `langOf`): zh, zh-TW, en, ja or ko.
NSString *sf_push_lang_of(NSString *locale);

// The language to say a push in: what the app group says (`SF_PUSH_LANGUAGE_*`: the person's choice, or the device's
// where they follow it), else what the cloud registered for the device (`lang` of the push), else the device's.
NSString *sf_notify_lang(NSString *group, NSString *pushed, NSString *device);

// `text` as JSON.parse reads it (strict, depth and size capped), nil where it throws.
id sf_json_parse(NSString *text);

// A finite number as JavaScript's String(n) writes it.
NSString *sf_js_number_string(double value);

// ---- ios_notify.m ----
// What the extension would show as the body of a push with `userInfo`: nil where it leaves the cloud's text.
NSString *sf_notify_render(NSDictionary *userInfo);
// What `push-lang.json` in the app group's container `dir` says under `key` (SF_PUSH_LANGUAGE_KEY or SF_PUSH_LANG_KEY).
NSString *sf_notify_lang_file_value(NSURL *dir, NSString *key);
#ifdef SF_NOTIFY_TEST
// Test seams (ios-notify-test.m, built with -DSF_NOTIFY_TEST: the extension carries none): what the app group says, or
// the directory its file is in, the device's language, the directory of the words, the cloud's origin; and where the
// rendering runs (to be held back: the system's time may run out first).
extern NSString *(^sf_notify_group_hook)(NSString *key);
extern NSURL *(^sf_notify_group_dir_hook)(void);
extern NSString *(^sf_notify_device_hook)(void);
extern NSString *(^sf_notify_words_hook)(void);
extern NSString *(^sf_notify_origin_hook)(void);
extern void (^sf_notify_render_hook)(dispatch_block_t render);
#endif
