# The release build's R8 (scripts/apk). The app's classes stay as they are, names, members and all: libinvar_android.so
# (stillfail_host_android.c, core_secure_android.c) finds them, their methods and their fields by name over JNI, and
# their native methods are bound by name (Java_dev_mbui_…); android-pion.sh keeps invar's host's (dev.invar.**) alike.
-keep class dev.mbui.** { *; }
# Keep local crash stacks readable without a mapping file.
-dontobfuscate
-keepattributes SourceFile,LineNumberTable
