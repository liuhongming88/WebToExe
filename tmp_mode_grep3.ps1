$files = @("app/src/stores/agent.ts","app/src/stores/webchat.ts","app/src/stores/devmode.ts","app/src/stores/orchestrator.ts","app/src/stores/brainProtocol.ts","app/src/stores/intake.ts","app/src/stores/requirement.ts")
foreach ($f in $files) {
  if (-not (Test-Path $f)) { Write-Output ("MISSING " + $f); continue }
  $c = Get-Content -Raw $f -ErrorAction SilentlyContinue
  if ($null -eq $c) { continue }
  Write-Output ("=====FILE " + $f)
  $lines = $c -split "`r?`n"
  foreach ($i in 0..([Math]::Min($lines.Count, 12000) - 1)) {
    $l = $lines[$i]
    if ($l -match "^\s*(async )?(public |private |protected )*(async )?[A-Za-z_][A-Za-z0-9_]*\s*\(" -or $l -match "^\s*(async )?[A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\)\s*:\s*") {
      Write-Output ("LINE " + ($i + 1) + " :: " + $l.Trim())
    }
  }
}
Write-Output "END_DONE"
