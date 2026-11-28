$f = "app/src/stores/agent.ts"
$c = Get-Content -Raw $f -ErrorAction SilentlyContinue
$lines = $c -split "`r?`n"
for ($i = 0; $i -lt $lines.Count; $i++) {
  $l = $lines[$i]
  if ($l -match "async [A-Za-z_][A-Za-z0-9_]*\s*\(" -or $l -match "^\s*(async )?[A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\)\s*:\s*(Promise|void|string|boolean|number)") {
    Write-Output ("LINE " + ($i + 1) + " :: " + $l.Trim())
  }
}
Write-Output "END_DONE"
