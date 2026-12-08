import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
}

val releaseStoreFile = providers.environmentVariable("DSH_ANDROID_KEYSTORE_FILE")
val releaseStorePassword = providers.environmentVariable("DSH_ANDROID_KEYSTORE_PASSWORD")
val releaseKeyAlias = providers.environmentVariable("DSH_ANDROID_KEY_ALIAS")
val releaseKeyPassword = providers.environmentVariable("DSH_ANDROID_KEY_PASSWORD")
val releaseSigningConfigured = listOf(
    releaseStoreFile,
    releaseStorePassword,
    releaseKeyAlias,
    releaseKeyPassword,
).all { it.isPresent && it.get().isNotBlank() }

/**
 * The UUID of the R8 mapping for this build.
 *
 * It is read from a file rather than generated here, because the build and the
 * upload must agree on it and the upload happens in CI after the build. The
 * release script writes the file before the build starts; a local build has
 * none and gets an empty value, which the SDK reads as "no mapping".
 *
 * The two packages of a release are built from different inputs and so produce
 * different mappings, even though they share an application id. Each needs its
 * own UUID, so the file is named after the variant the build is for.
 */
val proguardUuidVariant = providers.gradleProperty("sentryProguardVariant").orElse("iroh")
// Read as a file so its contents are a declared input: a new UUID then
// invalidates the manifest and the package instead of leaving them up to date.
// The value is needed at configuration time for the placeholder, and the file
// is registered as an input below for the tasks that write it out.
val proguardUuidFile = layout.projectDirectory.file("../sentry-proguard-uuid-${proguardUuidVariant.get()}.txt").asFile
val proguardUuid = proguardUuidFile.takeIf { it.isFile }?.readText()?.trim().orEmpty()

// Full builds include iroh; compatibility builds explicitly omit JNI libraries.
// Both variants retain the same application identity and release signer.
val irohNativeEnabled = providers.gradleProperty("irohNative").orElse("true").get() == "true"
val irohAbis = providers.gradleProperty("irohAbis").orElse("arm64-v8a,x86_64")
val irohJniOutput = layout.buildDirectory.dir("generated/iroh/jniLibs")
val irohRoot = rootProject.projectDir.resolve("../../..").canonicalFile
val irohNdk = providers.gradleProperty("irohNdk").orElse(providers.environmentVariable("ANDROID_NDK_HOME"))
val buildIrohTransport = tasks.register<Exec>("buildIrohTransport") {
    group = "build"
    description = "Build and verify selected Rust Android ABIs with an explicitly selected NDK"
    onlyIf { irohNativeEnabled }
    inputs.dir(irohRoot.resolve("native/iroh-android-transport/src"))
    inputs.file(irohRoot.resolve("native/iroh-android-transport/Cargo.toml"))
    inputs.dir(irohRoot.resolve("native/iroh-core/src"))
    inputs.file(irohRoot.resolve("native/iroh-core/Cargo.toml"))
    inputs.file(irohRoot.resolve("native/Cargo.lock"))
    inputs.file(irohRoot.resolve("scripts/build-android-transport.mjs"))
    inputs.property("abis", irohAbis)
    inputs.property("ndk", irohNdk.orElse("not-configured"))
    if (irohNativeEnabled && irohNdk.isPresent) inputs.file(file(irohNdk.get()).resolve("source.properties"))
    outputs.dir(irohJniOutput)
    doFirst {
        val selectedNdk = irohNdk.orNull
            ?: error("Native builds require -PirohNdk=<NDK directory> or ANDROID_NDK_HOME")
        commandLine(
            "node", irohRoot.resolve("scripts/build-android-transport.mjs").absolutePath,
            "--ndk", selectedNdk,
            "--abis", irohAbis.get(),
            "--output", irohJniOutput.get().asFile.absolutePath,
        )
    }
}

android {
    namespace = "io.github.sayach.dshmobile"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.sayach.dshmobile"
        minSdk = 29
        targetSdk = 36
        versionCode = 101
        versionName = "0.8.8"
        buildConfigField("boolean", "IROH_NATIVE_ENABLED", irohNativeEnabled.toString())
        // Supplied with -PmipushAppId=... -PmipushAppKey=... after the Xiaomi
        // console issues them. Empty keeps registration off.
        buildConfigField("String", "MIPUSH_APP_ID", "\"" + providers.gradleProperty("mipushAppId").orElse("").get() + "\"")
        buildConfigField("String", "MIPUSH_APP_KEY", "\"" + providers.gradleProperty("mipushAppKey").orElse("").get() + "\"")
        // The UUID of the R8 mapping this build produces. The SDK sends it with
        // a crash, and the server matches the obfuscated names to the mapping
        // uploaded under the same UUID; without it a release stack reads
        // `a.b.c` and cannot be recovered, because the mapping exists only on
        // the machine that built it.
        //
        // It is read from a file rather than generated, because the build and
        // the upload must agree on it, and the upload happens in CI after the
        // build. The file is written by the release script before the build
        // starts; a local build has none and gets an empty value, which the SDK
        // treats as "no mapping".
        manifestPlaceholders["sentryProguardUuid"] = proguardUuid
    }

    signingConfigs {
        create("release") {
            if (releaseSigningConfigured) {
                storeFile = file(releaseStoreFile.get())
                storePassword = releaseStorePassword.get()
                keyAlias = releaseKeyAlias.get()
                keyPassword = releaseKeyPassword.get()
            }
        }
    }

    buildTypes {
        debug {
            // Installable beside the release app: a distinct applicationId makes
            // Android treat this as a separate app with its own data and pairing.
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        release {
            isMinifyEnabled = true
            if (releaseSigningConfigured) signingConfig = signingConfigs.getByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    lint {
        checkTestSources = false
    }

    sourceSets.getByName("test").resources.srcDir("../../contract")
    if (irohNativeEnabled) {
        // AGP 9 rejects a Provider in the SourceSet API ("You cannot add Provider
        // instances to the Android SourceSet API"), so the generated directory is
        // resolved to a plain File. That is safe here because the path is a fixed
        // build-directory location; the task dependency below still produces it.
        sourceSets.getByName("main").jniLibs.srcDir(irohJniOutput.get().asFile)
    }
    packaging.jniLibs.useLegacyPackaging = false
    // The selected NDK strips and verifies these libraries before Gradle packages them.
    packaging.jniLibs.keepDebugSymbols.add("**/libdsh_mobile_iroh_android_transport.so")
}

if (irohNativeEnabled) {
    tasks.named("preBuild").configure { dependsOn(buildIrohTransport) }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.webkit:webkit:1.18.0")
    // Periodic widget refresh with no resident service; Android's floor is 15 minutes.
    implementation("androidx.work:work-runtime-ktx:2.10.1")
    // MiPush client: inert until AppID/AppKey are configured for the build.
    implementation(fileTree(mapOf("dir" to "libs", "include" to listOf("*.aar", "*.jar"))))
    implementation("com.google.zxing:core:3.5.4")
    // Crash reporting for the Java/Kotlin side only. `io.sentry:sentry-android`
    // is the aggregate artifact: it also pulls in `sentry-android-replay`,
    // which records the screen, and `sentry-android-ndk`, which would add native
    // libraries to the compatibility APK that is documented as shipping none.
    // Neither is acceptable here, so the core artifact is used directly.
    implementation("io.sentry:sentry-android-core:8.66.0")
    if (irohNativeEnabled) {
        val lockText = providers.fileContents(layout.projectDirectory.file("../../../../native/Cargo.lock")).asText.get()
        val shim = Regex("(?m)^name = \"rustls-platform-verifier-android\"\\r?\\nversion = \"([^\"]+)\"")
            .findAll(lockText).toList().singleOrNull()
            ?: error("Cargo.lock must contain exactly one Android platform verifier version")
        implementation("org.rustls:rustls-platform-verifier:${shim.groupValues[1]}")
    }
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20260814")
}
