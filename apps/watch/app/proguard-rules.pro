# JNI: watch_core.c calls Core.said, and binds Core's native methods by name.
-keep class fail.still.watch.Core { *; }
# Hermes answers String's normalize, localeCompare, toLocale…Case and Intl in Java, found by name over JNI, as fbjni's
# own classes are (matching pion/app/android/app/proguard-rules.pro).
-keep class com.facebook.hermes.unicode.** { *; }
-keep class com.facebook.hermes.intl.** { *; }
-keep class com.facebook.jni.** { *; }
-keep class com.facebook.soloader.nativeloader.** { *; }
-dontwarn javax.annotation.**
