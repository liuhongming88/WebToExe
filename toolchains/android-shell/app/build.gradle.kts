// 极简 WebView 壳 · app 模块
plugins {
    id("com.android.application")
}

android {
    namespace = "com.webtoexe.shell"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.webtoexe.shell"
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "1.0"
    }

    buildTypes {
        release {
            // 壳模板只需要能装、能跑；正式发布请自行配置签名（apksigner / Android Studio）
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
