import groovy.json.JsonSlurper

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

fun readRootPackageVersion(): String {
    val pkgFile = rootProject.file("../package.json")
    if (!pkgFile.exists()) return "0.1.0"
    @Suppress("UNCHECKED_CAST")
    val parsed = JsonSlurper().parse(pkgFile) as Map<String, Any?>
    return (parsed["version"] as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: "0.1.0"
}

val resolvedVersion: String =
    (project.findProperty("waterdropVersion") as? String)?.trim()?.takeIf { it.isNotEmpty() }
        ?: System.getenv("WATERDROP_VERSION")?.trim()?.takeIf { it.isNotEmpty() }
        ?: readRootPackageVersion()

fun computeVersionCode(version: String): Int {
    val stable = Regex("""^(\d+)\.(\d+)\.(\d+)$""").matchEntire(version)
    if (stable != null) {
        val major = stable.groupValues[1].toInt()
        val minor = stable.groupValues[2].toInt()
        val patch = stable.groupValues[3].toInt()
        return major * 100_000_000 + minor * 1_000_000 + patch * 1_000 + 999
    }
    val beta = Regex("""^(\d+)\.(\d+)\.(\d+)-testing\.(\d+)$""").matchEntire(version)
    if (beta != null) {
        val major = beta.groupValues[1].toInt()
        val minor = beta.groupValues[2].toInt()
        val patch = beta.groupValues[3].toInt()
        val n = beta.groupValues[4].toInt().coerceIn(1, 998)
        return major * 100_000_000 + minor * 1_000_000 + patch * 1_000 + n
    }
    return 100_000
}

val updateChannel: String =
    if (resolvedVersion.contains("-testing.")) "testing" else "latest"

val releaseKeystoreFile: String? = System.getenv("ANDROID_KEYSTORE_FILE")?.takeIf { it.isNotBlank() }
val releaseKeystorePassword: String? = System.getenv("ANDROID_KEYSTORE_PASSWORD")?.takeIf { it.isNotBlank() }
val releaseKeyAlias: String? = System.getenv("ANDROID_KEY_ALIAS")?.takeIf { it.isNotBlank() }
val releaseKeyPassword: String? = System.getenv("ANDROID_KEY_PASSWORD")?.takeIf { it.isNotBlank() }
val hasReleaseSigning =
    releaseKeystoreFile != null &&
        releaseKeystorePassword != null &&
        releaseKeyAlias != null &&
        releaseKeyPassword != null &&
        file(releaseKeystoreFile).exists()

println("WaterDrop Android: version=$resolvedVersion (code=${computeVersionCode(resolvedVersion)}), channel=$updateChannel, signing=${if (hasReleaseSigning) "release" else "debug"}")

android {
    namespace = "dev.jubarte.waterdrop"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.jubarte.waterdrop"
        minSdk = 26
        targetSdk = 35
        versionCode = computeVersionCode(resolvedVersion)
        versionName = resolvedVersion

        buildConfigField("String", "UPDATE_CHANNEL", "\"$updateChannel\"")
        buildConfigField("String", "GITHUB_OWNER", "\"MusicMaster4\"")
        buildConfigField("String", "GITHUB_REPO", "\"WaterDrop\"")

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseKeystoreFile!!)
                storePassword = releaseKeystorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.sharetarget:sharetarget:1.2.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.activity:activity-compose:1.9.3")

    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.animation:animation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("io.coil-kt:coil-compose:2.7.0")

    // Built-in QR scanner (CameraX + pure-Java ZXing, zero Play Services dependency)
    val cameraXVersion = "1.4.1"
    implementation("androidx.camera:camera-core:$cameraXVersion")
    implementation("androidx.camera:camera-camera2:$cameraXVersion")
    implementation("androidx.camera:camera-lifecycle:$cameraXVersion")
    implementation("androidx.camera:camera-view:$cameraXVersion")
    implementation("com.google.zxing:core:3.5.3")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
    testImplementation("com.squareup.okhttp3:okhttp-tls:4.12.0")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("org.json:json:20240303")
}

// Each benchmark plan needs a fresh test execution.
tasks.withType<Test>().configureEach {
    inputs.property("benchRun", providers.gradleProperty("benchRun").orElse(""))
}
