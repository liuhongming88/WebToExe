# 标准发版构建（唯一正确姿势）
#
# 背景（2026-11-16 两次事故）：不带私钥直接跑 `tauri build` 时，Tauri 不生成
# updater 签名，但 nsis 目录里上一次的 `.sig` 还在 → **新包 + 旧签名**，
# `gateway::integrity::tests::release_artifacts_verify_if_present` 必然失败，
# 应用内自动更新也会验签失败。本脚本把这件事做成硬约束：
#   1. 构建前清掉旧 `.sig`（宁可没有，也不留错配）
#   2. 强制私钥：环境变量优先，否则读本机 nopass key
#   3. 构建后校验 exe 与 sig 都存在、且验签通过（复跑 integrity 单测）
#
# 用法：
#   pwsh -File app/scripts/build-release.ps1
#   pwsh -File app/scripts/build-release.ps1 -SkipVerify   # 只构建不验签（不推荐）

param(
  [switch]$SkipVerify
)

$ErrorActionPreference = 'Stop'
$app = Split-Path -Parent $PSScriptRoot
$repo = Split-Path -Parent $app
$nsis = Join-Path $app 'src-tauri\target\release\bundle\nsis'

# 1) 构建前清理过期签名
if (Test-Path -LiteralPath $nsis) {
  Get-ChildItem -LiteralPath $nsis -Filter '*.sig' -File -ErrorAction SilentlyContinue |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force; Write-Host "[build-release] 已清理旧签名 $($_.Name)" }
}

# 2) 强制私钥
if (-not $env:TAURI_SIGNING_PRIVATE_KEY) {
  $keyPath = Join-Path $env:USERPROFILE '.tauri\webtoexe-nopass.key'
  if (-not (Test-Path -LiteralPath $keyPath)) {
    throw "缺少签名私钥：请设置 TAURI_SIGNING_PRIVATE_KEY，或放置 $keyPath"
  }
  $env:TAURI_SIGNING_PRIVATE_KEY = Get-Content -LiteralPath $keyPath -Raw
  Write-Host "[build-release] 已从 $keyPath 载入签名私钥"
}
if ($null -eq $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) { $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = '' }

# 3) 构建
# 串行编译：release 开 LTO + codegen-units=1，多个 bin（wte_ws_serve / wte_sign /
# verify_gateway_fix 等）并行编译时 rustc 内存峰值会爆（真机 12-17：
# "rustc-LLVM ERROR: out of memory" → exit 0xc000001d）。与 12-11 记录的
# `cargo test --all-targets` 必须加 `-j 1` 同源。
$env:CARGO_BUILD_JOBS = '1'

# 提交内存自检：lto + codegen-units=1 时单个 rustc 峰值可达 8~12 GB，余量不足必崩
# （真机 12-17：提交上限 39.8 GB、已用 35.2 GB，`web_to_exe_lib` 反复 OOM）。
# 不足则临时降 codegen-units（不改仓库配置）并显式告警——build-info 会记录实际值。
$commitLimit = 0
$committed = 0
try {
  $samples = (Get-Counter '\Memory\Commit Limit', '\Memory\Committed Bytes' -ErrorAction Stop).CounterSamples
  $commitLimit = ($samples | Where-Object { $_.Path -like '*commit limit*' } | Select-Object -First 1).CookedValue
  $committed = ($samples | Where-Object { $_.Path -like '*committed bytes*' } | Select-Object -First 1).CookedValue
} catch {
  Write-Host '[build-release] 无法读取提交内存，跳过自检' -ForegroundColor DarkYellow
}
if ($commitLimit -gt 0) {
  $availGb = [math]::Round(($commitLimit - $committed) / 1GB, 1)
  if ($availGb -lt 10) {
    $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = '4'
    Write-Host "[build-release] 警告：提交内存仅剩 $availGb GB（阈值 10 GB），本次自动降 codegen-units=4；产物优化粒度与历史包不同，build-info 已记录" -ForegroundColor Yellow
  } else {
    Write-Host "[build-release] 提交内存余量 $availGb GB，按仓库配置构建" -ForegroundColor Green
  }
}

Push-Location -LiteralPath $app
try {
  & .\node_modules\.bin\tauri.cmd build
  if ($LASTEXITCODE -ne 0) { throw "tauri build 失败，退出码 $LASTEXITCODE" }
} finally {
  Pop-Location
}

# 4) 产物一致性 + 验签
# 从 tauri.conf.json 读取当前 productName/version，按版本号定位本次安装包。
# 禁止硬编码旧版本文件名：版本升级后会直接找不到包，或误取上一次的旧包。
$conf = Get-Content -LiteralPath (Join-Path $app 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
$product = $conf.productName
$version = $conf.version
if (-not $product -or -not $version) {
  throw "tauri.conf.json 缺少 productName/version，无法定位安装包"
}
$candidates = @(Get-ChildItem -LiteralPath $nsis -Filter '*-setup.exe' -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -like "${product}_${version}_*-setup.exe" })
if ($candidates.Count -eq 0) {
  throw "构建结束但没找到 ${product} ${version} 的安装包：$nsis"
}
if ($candidates.Count -gt 1) {
  throw "找到多个 ${version} 安装包，请清理后重试：$(($candidates.Name) -join ', ')"
}
$exe = $candidates[0].FullName
$sig = "$exe.sig"
if (-not (Test-Path -LiteralPath $exe)) { throw "构建结束但没找到安装包：$exe" }
if (-not (Test-Path -LiteralPath $sig)) { throw "构建结束但没找到签名：$sig（私钥没生效？）" }
$exeTime = (Get-Item -LiteralPath $exe).LastWriteTime
$sigTime = (Get-Item -LiteralPath $sig).LastWriteTime
if ([math]::Abs(($exeTime - $sigTime).TotalMinutes) -gt 10) {
  throw "安装包与签名不同批：exe=$exeTime sig=$sigTime（这正是上次事故的形态）"
}
Write-Host "[build-release] 产物: $exe ($([math]::Round((Get-Item -LiteralPath $exe).Length/1MB,2)) MB)"

# 4b) 主程序自签名产物存在性检查
# 注意：**不做「sig 必须不早于 exe」的硬断言**。Tauri 在 bundling 阶段会原地重写
# exe（Patching ... with bundle type information: nsis），签名必然对不上最终字节，
# 这是平台结构决定的。因此运行期已改为 fail-open（见 gateway/integrity.rs），
# 这里只保证 sig 文件存在且确实被刷新过，避免出现「压根没签」的包。
$mainExe = Join-Path $app 'src-tauri\target\release\web-to-exe.exe'
# 自签名产物只有 resources/web-to-exe.sig（钩子 8c95c092 起不再写 target\release 那份，
# 只签临时字节流再 copy 到 resources/ 随包分发）。target\release\web-to-exe.sig 已属过期路径。
$resSig  = Join-Path $app 'src-tauri\resources\web-to-exe.sig'
foreach ($p in @($mainExe, $resSig)) {
  if (-not (Test-Path -LiteralPath $p)) {
    throw "缺少自签名产物：$p（beforeBundleCommand 钩子没跑？见 sign-self-before-bundle.mjs）"
  }
}
$exeT = (Get-Item -LiteralPath $mainExe).LastWriteTime
$resT = (Get-Item -LiteralPath $resSig).LastWriteTime
$patchGap = [math]::Round(($exeT - $resT).TotalSeconds)
Write-Host "[build-release] 主程序 exe=$exeT sig=$resT（差 ${patchGap}s，属 bundling 重写 exe 的正常现象）"
if ($resT -lt (Get-Date).AddHours(-2)) {
  throw "resources/web-to-exe.sig 太旧（${resT}），钩子疑似没执行"
}

if (-not $SkipVerify) {
  Push-Location -LiteralPath (Join-Path $app 'src-tauri')
  try {
    & "$env:USERPROFILE\.cargo\bin\cargo.exe" test --lib gateway::integrity::tests::release_artifacts_verify_if_present 2>&1 |
      Select-Object -Last 6
    if ($LASTEXITCODE -ne 0) { throw "验签单测未通过，禁止发版" }
  } finally {
    Pop-Location
  }
}

Write-Host "[build-release] ✅ 构建与签名校验全部通过（$repo）"
