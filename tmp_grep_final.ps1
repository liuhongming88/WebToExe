$File = "app/src/stores/agent.ts"
$c = Get-Content -Raw $File -ErrorAction SilentlyContinue
$lines = $c -split "`r?`n"
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($lines[$i].Contains("模块一/三 主链") -or $lines[$i].Contains("rescueWithTools(detail, currentCode)")) {
    Write-Output ("LINE " + ($i + 1) + " :: " + $lines[$i].Trim())
  }
}
Write-Output "END_DONE"
