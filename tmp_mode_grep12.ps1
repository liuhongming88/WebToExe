$dirs = @("app/src")
$out = @()
foreach ($d in $dirs) {
  if (-not (Test-Path $d)) { Write-Output ("MISSING " + $d); continue }
  $files = Get-ChildItem -Recurse $d -File -ErrorAction SilentlyContinue
  foreach ($f in $files) {
    $c = Get-Content -Raw $f.FullName -ErrorAction SilentlyContinue
    if ($null -eq $c) { continue }
    $h = $c | Select-String -Pattern "专业模式|专业|开发者模式|儿童模式" -ErrorAction SilentlyContinue
    foreach ($x in $h) { $out += ($f.FullName + " :: LINE " + $x.LineNumber) }
  }
}
$out | Select-Object -First 300
Write-Output "END_DONE"
