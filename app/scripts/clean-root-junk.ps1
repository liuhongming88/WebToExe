# 根目录杂物清理（默认 dry-run，可逆）
#
# 背景：仓库根的调试残留（临时回显、构建日志、一次性报告）已被 .gitignore 覆盖，
# 但磁盘上还在，导致 `ls` 不可读、误拷误提交风险高。
#
# 策略：
#   - 只处理「明确的调试残留」：tmp_*、*.log、report.md、stats.json、tmp_*.out/txt。
#   - 一律「移动」到 .local-trash/<日期>/，不物理删除 —— 后悔可原路搬回。
#   - 大件（*setup.exe、*.7z、logo.png、latest.json）不动，交用户自己决定。
#
# 用法：
#   pwsh -File app/scripts/clean-root-junk.ps1              # 只打印将移动什么
#   pwsh -File app/scripts/clean-root-junk.ps1 -Apply       # 真正移动
#   pwsh -File app/scripts/clean-root-junk.ps1 -Apply -Restore <目录名>   # 还原某一批
[CmdletBinding()]
param(
  [switch]$Apply,
  [string]$Restore
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$trashRoot = Join-Path $repoRoot '.local-trash'

function Restore-Batch([string]$batch) {
  $dir = Join-Path $trashRoot $batch
  if (-not (Test-Path -LiteralPath $dir)) { throw "找不到批次目录：$dir" }
  $moved = 0
  Get-ChildItem -LiteralPath $dir -File | ForEach-Object {
    $dest = Join-Path $repoRoot $_.Name
    if (Test-Path -LiteralPath $dest) {
      Write-Host "跳过（目标已存在）：$($_.Name)" -ForegroundColor Yellow
    } else {
      Move-Item -LiteralPath $_.FullName -Destination $dest
      $moved++
    }
  }
  Write-Host "已还原 $moved 个文件到仓库根。" -ForegroundColor Green
}

if ($Restore) { Restore-Batch $Restore; return }

# 只匹配根目录一层；不含目录
$patterns = @(
  'tmp_*.txt', 'tmp_*.out', 'tmp_*.log',
  '*.log',
  'report.md', 'stats.json'
)
# 绝不动的白名单：入库文档与仓库门面（即便命中上面的模式）
$keep = @('README.md', 'LICENSE', 'AGENTS.md', 'CONTEXT.md', 'PROJECT_REPORT.md', '.gitignore')

$candidates = @()
foreach ($p in $patterns) {
  Get-ChildItem -LiteralPath $repoRoot -File -Filter $p -ErrorAction SilentlyContinue |
    Where-Object { $keep -notcontains $_.Name } |
    ForEach-Object { $candidates += $_ }
}
$candidates = $candidates | Sort-Object FullName -Unique

if (-not $candidates -or $candidates.Count -eq 0) {
  Write-Host "仓库根没有需要清理的调试残留。" -ForegroundColor Green
  return
}

$totalKB = [math]::Round((($candidates | Measure-Object -Property Length -Sum).Sum) / 1KB, 1)
Write-Host "命中 $($candidates.Count) 个文件，合计 $totalKB KB：" -ForegroundColor Cyan
$candidates | Sort-Object Length -Descending | ForEach-Object {
  "  {0,10:N1} KB  {1}" -f ($_.Length / 1KB), $_.Name
}

if (-not $Apply) {
  Write-Host ""
  Write-Host "当前是 dry-run。确认无误后加 -Apply 执行（移动到 .local-trash/<日期>/，可还原）。" -ForegroundColor Yellow
  return
}

$batch = Get-Date -Format 'yyyyMMdd-HHmmss'
$dest = Join-Path $trashRoot $batch
New-Item -ItemType Directory -Path $dest -Force | Out-Null
foreach ($f in $candidates) {
  Move-Item -LiteralPath $f.FullName -Destination (Join-Path $dest $f.Name)
}
Write-Host "已移动到 $dest（$($candidates.Count) 个）。还原：pwsh -File app/scripts/clean-root-junk.ps1 -Restore $batch" -ForegroundColor Green
