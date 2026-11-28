$files = @(
  "app/src/App.vue",
  "app/src/components/layout/MainLayout.vue",
  "app/src/components/layout/Header.vue",
  "app/src/components/layout/TitleBar.vue",
  "app/src/components/TabBar.vue",
  "app/src/components/workbench/FloatingDock.vue"
)
foreach ($f in $files) {
  if (-not (Test-Path $f)) { Write-Output ("MISSING " + $f); continue }
  $c = Get-Content -Raw $f -ErrorAction SilentlyContinue
  if ($null -eq $c) { continue }
  Write-Output ("=====FILE " + $f)
  $lines = $c -split "`r?`n"
  for ($i = 0; $i -lt [Math]::Min($lines.Count, 900); $i++) {
    $l = $lines[$i]
    if ($l -match "kid|Kid|dev|Dev|devmode|kidmode|sessionMode|sessionMode|webchat|webChat|WebChat|isBuild|isChat|enabled") {
      Write-Output ("LINE " + ($i + 1) + " :: " + $l.Trim())
    }
  }
}
Write-Output "END_DONE"
