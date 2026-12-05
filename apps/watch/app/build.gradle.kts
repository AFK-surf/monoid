plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "fail.still.watch"
    compileSdk = 35
    ndkVersion = "27.2.12479018"

    defaultConfig {
        applicationId = "fail.still.watch"
        // ColorOS Watch (OPPO's watches sold in China: Android 11, 32-bit, no Google services) and Wear OS 3 and later; 29 as
        // the core's engine is built for (scripts/native.sh).
        minSdk = 29
        targetSdk = 35
        versionCode = 24
        versionName = "0.7.3"
        // Optional self-update feed JSON URL passed at build time via -PwatchUpdateUrl=<url>. Empty disables OTA UI.
        val updateUrl = (project.findProperty("watchUpdateUrl") as String?)?.trim().orEmpty()
        buildConfigField("String", "UPDATE_URL", "\"${updateUrl.replace("\\", "\\\\").replace("\"", "\\\"")}\"")
        // the ABIs scripts/native.sh built the engine for: armeabi-v7a (OPPO's watches), -Pabis=x86_64 for an emulator
        val abis = (project.findProperty("abis") as String?)?.split(",") ?: listOf("armeabi-v7a")
        ndk { abiFilters += abis }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Signed with the debug key, to be side-loaded with adb (README.md).
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    // the JNI over the core's engine (src/main/cpp)
    externalNativeBuild { cmake { path = file("src/main/cpp/CMakeLists.txt") } }
    packaging {
        jniLibs {
            useLegacyPackaging = true
            // hermes-android and fbjni bring their own builds of what scripts/native.sh put in jniLibs: the same versions
            pickFirsts += listOf("**/libhermes.so", "**/libfbjni.so", "**/libc++_shared.so", "**/libjsi.so")
        }
    }
}

dependencies {
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.wear.compose:compose-material:1.4.0")
    implementation("androidx.wear.compose:compose-foundation:1.4.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.work:work-runtime-ktx:2.10.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.google.zxing:core:3.5.3")
    // the Java Hermes answers normalize and Intl in, and what loads it (matching pion/app/android/apk.lock)
    implementation("com.facebook.react:hermes-android:0.81.4")
    implementation("com.facebook.fbjni:fbjni:0.7.0")
    implementation("com.facebook.soloader:nativeloader:0.10.5")
}
