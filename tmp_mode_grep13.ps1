$dirs = @("app/src")
$out = @()
foreach ($d in $dirs) {
  if (-not (Test-Path $d)) { continue }
  $files = Get-ChildItem -Recurse $d -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match "\.(spec|test)\.(ts|vue)$" }
  foreach ($f in $files) {
    $c = Get-Content -Raw $f.FullName -ErrorAction SilentlyContinue
    if ($null -eq $c) { continue }
    $h = $c | Select-String -Pattern "ModeSwitch|kidmode|devmode|kid\.enabled|dev\.enabled|sessionMode|finalFallback|fallbackToApi" -ErrorAction SilentlyContinue
    foreach ($x in $h) { $out += ($f.FullName + " :: LINE " + $x.LineNumber) }
  }
}
$out | Select-Object -First 400
Write-Output "END_DONE"
