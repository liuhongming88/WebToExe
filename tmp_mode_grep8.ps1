$files = @("app/src/stores/agent.ts")
foreach ($f in $files) {
  if (-not (Test-Path $f)) { Write-Output ("MISSING " + $f); continue }
  $c = Get-Content -Raw $f -ErrorAction SilentlyContinue
  if ($null -eq $c) { continue }
  Write-Output ("=====FILE " + $f)
  $lines = $c -split "`r?`n"
  for ($i = 0; $i -lt $lines.Count; $i++) {
    $l = $lines[$i].TrimEnd()
    if ($l -match "^  (async |private |public |protected )?async [A-Za-z_][A-Za-z0-9_]*\s*\(" -or $l -match "^  [A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\)\s*:\s*[A-Za-z]") {
      Write-Output ("LINE " + ($i + 1) + " :: " + $l)
    }
  }
}
Write-Output "END_DONE"
