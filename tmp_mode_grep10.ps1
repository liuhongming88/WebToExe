$f = "app/src/stores/agent.ts"
$c = Get-Content -Raw $f -ErrorAction SilentlyContinue
$lines = $c -split "`r?`n"
for ($i = 0; $i -lt $lines.Count; $i++) {
  $l = $lines[$i]
  if ($l -match "resolvePlatformMode|PlatformMode|platformMode") {
    Write-Output ("LINE " + ($i + 1) + " :: " + $l.Trim())
  }
}
Write-Output "END_DONE"
