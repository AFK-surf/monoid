// What the app tells its notification service extension (ios/notify/ios_notify.m) of the person's language, through one
// small JSON file in the app group's container (`InvarAppGroup`, as the share extension's inbox is: never NSUserDefaults,
// whose use Apple asks a declared reason for): the app writes it (stillfail_host_pushed_apple.m `push.lang`), the
// extension reads it, so both are held to these names and values here.
#ifndef STILLFAIL_PUSH_LANG_H
#define STILLFAIL_PUSH_LANG_H

// What the person chose in the app's settings (its `language`: zh, zh-TW, en, ja or ko), or SF_PUSH_LANGUAGE_SYSTEM
// where they follow the device's. Never written: the app has not been opened since it learned to (the extension
// then says what the cloud registered for the device, `lang` of a push).
#define SF_PUSH_LANG_FILE @"push-lang.json"
// (the most bytes of it the extension reads: {"language", "lang"}, each a name of at most 64 characters)
#define SF_PUSH_LANG_FILE_MAX 1024
#define SF_PUSH_LANGUAGE_KEY @"language"
#define SF_PUSH_LANGUAGE_SYSTEM @"system"
// The language the app shows now (a diagnosis, and what a settings read finds when the person's choice is unreadable).
#define SF_PUSH_LANG_KEY @"lang"

#endif
