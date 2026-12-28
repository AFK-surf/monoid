# What the iOS notification service extension never refers to (sourced by ios.sh and ios-product-test.sh): a core or
# SQLite (it starts none), NSUserDefaults (Apple asks a declared reason for its use, and the app group's language is a file),
# the Keychain and the network (it does neither). `nm -u` of its objects and of its linked binary are held to it.
NOTIFY_FORBIDDEN='mb_core_|sqlite3_|NSUserDefaults|SecItem|NSURLSession'
