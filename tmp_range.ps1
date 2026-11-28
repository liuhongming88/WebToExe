param([int]$Start, [int]$End, [string]$File = "app/src/stores/agent.ts")
$c = Get-Content -Raw $File -ErrorAction SilentlyContinue
if ($null -eq $c) { Write-Output "MISSING $File"; exit 0 }
$lines = $c -split "`r?`n"
for ($i = [Math]::Max(0, $Start - 1); $i -lt [Math]::Min($lines.Count, $End); $i++) {
  Write-Output (("{0}: {1}" -f ($i + 1), $lines[$i]))
}
Write-Output "END_DONE"
