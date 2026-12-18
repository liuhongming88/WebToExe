# 按分类跑 #[ignore] 手动用例。
#
# 分类标签是唯一可信来源（门禁：app/tests/ignored-taxonomy.spec.ts）：
#   requires-net        需要外网 / 免费池 / 本地网关在线
#   requires-toolchain  需要真实编译器 / node / npx / uv / 引擎二进制
#   requires-local-ui   需要本机装好的软件、可见窗口、外部样本
#   manual-probe        人工触发的探针（要喂环境变量或看输出判断）
#   stale               已不可复现，待删（跑它没有意义，仅登记）
#
# 用法：
#   .\run_ignored.ps1 -List                    # 只看清单，不跑
#   .\run_ignored.ps1 -Category requires-net   # 只跑联网类
#   .\run_ignored.ps1                          # 跑全部（默认 all）
param(
  [ValidateSet("all", "requires-net", "requires-toolchain", "requires-local-ui", "manual-probe", "stale")]
  [string]$Category = "all",
  [switch]$List,
  [switch]$NoCapture
)

$ErrorActionPreference = "Stop"
# 本机内存紧张：并行编译会 rustc OOM（AGENTS.md §2），一律串行
$env:CARGO_BUILD_JOBS = "1"

$srcDir = Join-Path $PSScriptRoot "../src-tauri/src"
$crateDir = Join-Path $PSScriptRoot "../src-tauri"

# 收集「分类 → 测试函数名」：ignore 属性下面几行内必是 fn
$entries = @{}
Get-ChildItem -Path $srcDir -Recurse -Filter *.rs | ForEach-Object {
  $lines = Get-Content -LiteralPath $_.FullName
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '#\[ignore\s*=\s*"(?<cat>[a-z-]+):') {
      $cat = $Matches['cat']
      for ($j = $i + 1; $j -lt [Math]::Min($lines.Count, $i + 6); $j++) {
        if ($lines[$j] -match '(?:async\s+)?fn\s+(?<name>[A-Za-z0-9_]+)') {
          if (-not $entries.ContainsKey($cat)) {
            $entries[$cat] = New-Object System.Collections.Generic.List[string]
          }
          $entries[$cat].Add($Matches['name'])
          break
        }
      }
    }
  }
}

Write-Host "[run_ignored] 分类统计："
foreach ($k in ($entries.Keys | Sort-Object)) {
  Write-Host ("  {0,-18} {1,3} 个" -f $k, $entries[$k].Count)
}

if ($Category -ne "all") {
  if (-not $entries.ContainsKey($Category)) {
    Write-Host "[run_ignored] 分类 '$Category' 下没有用例，退出"
    exit 0
  }
  $names = $entries[$Category]
} else {
  $names = @()
  foreach ($k in $entries.Keys) { $names += $entries[$k] }
}

if ($List) {
  foreach ($n in ($names | Select-Object -Unique | Sort-Object)) { Write-Host "  $n" }
  exit 0
}

if ($Category -eq "stale") {
  Write-Host "[run_ignored] stale 分类只登记不执行；确认不可复现请直接删除用例"
  exit 0
}

Push-Location $crateDir
$failed = @()
try {
  if ($Category -eq "all") {
    # 一次全跑：过滤交给测试框架，避免逐个编译/启动
    $cargoArgs = @("test", "--lib", "--", "--ignored", "--test-threads=1")
    if (-not $NoCapture) { $cargoArgs += "--nocapture" }
    & cargo @cargoArgs
    if ($LASTEXITCODE -ne 0) { $failed += "all" }
  } else {
    foreach ($name in ($names | Select-Object -Unique)) {
      Write-Host "[run_ignored] === $name ==="
      $cargoArgs = @("test", "--lib", $name, "--", "--ignored", "--test-threads=1")
      if (-not $NoCapture) { $cargoArgs += "--nocapture" }
      & cargo @cargoArgs
      if ($LASTEXITCODE -ne 0) { $failed += $name }
    }
  }
} finally {
  Pop-Location
}

if ($failed.Count -gt 0) {
  Write-Host ("[run_ignored] 失败：{0}" -f ($failed -join ", ")) -ForegroundColor Red
  exit 1
}
Write-Host "[run_ignored] 全部通过" -ForegroundColor Green
