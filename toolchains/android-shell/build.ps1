# 一键编译 WebView 壳模板，并投放到平台约定位置
#   .\build.ps1
# 前置条件：JDK 17 + Android SDK + Gradle（或用 Android Studio 打开本目录直接 Build APK）

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$sdk = if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } elseif ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { $null }

Write-Host "[1/3] 检查构建环境…" -ForegroundColor Cyan
if (-not $sdk) {
  Write-Host "  ✗ 未检测到 Android SDK：请设置环境变量 ANDROID_HOME 指向 SDK 根目录（约需 3GB 磁盘）" -ForegroundColor Red
  Write-Host "    下载：https://developer.android.com/studio" -ForegroundColor Yellow
  exit 1
}
$gradle = Get-Command gradle -ErrorAction SilentlyContinue
if (-not $gradle) {
  Write-Host "  ✗ 未检测到 gradle：请安装 Gradle 8.x 并加入 PATH，或直接用 Android Studio 打开本目录后 Build APK" -ForegroundColor Red
  exit 1
}
Write-Host "  ✓ ANDROID_HOME = $sdk" -ForegroundColor Green
Write-Host "  ✓ gradle = $($gradle.Source)" -ForegroundColor Green

Write-Host "[2/3] 编译壳工程（assembleDebug）…" -ForegroundColor Cyan
Push-Location $root
try {
  & $gradle.Source assembleDebug --no-daemon
  if ($LASTEXITCODE -ne 0) { throw "gradle 构建失败（退出码 $LASTEXITCODE）" }
} finally {
  Pop-Location
}

$apk = Join-Path $root "app\build\outputs\apk\debug\app-debug.apk"
if (-not (Test-Path $apk)) { Write-Host "  ✗ 未找到产物：$apk" -ForegroundColor Red; exit 1 }

Write-Host "[3/3] 投放到平台模板目录…" -ForegroundColor Cyan
$destDir = Join-Path $env:APPDATA "WebToExe\toolchains\android"
New-Item -ItemType Directory -Force -Path $destDir | Out-Null
$dest = Join-Path $destDir "apk-template.apk"
Copy-Item -Force -Path $apk -Destination $dest

$mb = [math]::Round((Get-Item $dest).Length / 1MB, 2)
Write-Host "  ✓ 壳模板已就绪：$dest（$mb MB）" -ForegroundColor Green
Write-Host "现在可以在平台里用 mobile_web 技能生成 H5 页面并打包 app.apk 了。" -ForegroundColor Green
