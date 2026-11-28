param([string]$File = "app/src/stores/agent.ts")
$c = Get-Content -Raw $File -ErrorAction SilentlyContinue
if ($null -eq $c) { Write-Output "MISSING $File"; exit 0 }
$lines = $c -split "`r?`n"
$hits = @()
for ($i = 0; $i -lt $lines.Count; $i++) {
  $l = $lines[$i]
  if ($l -match "fallbackToApi|finalFallback|handleInputMissingFinal|async routeAndSend|async refineCode|async applyCode|async tryForceCapture|async onWebAiCode|async probeAndFinish|async runVerifyHooks|async dispatch|async sendToWeb|async send\(" -and $l.Trim().Length -gt 0) {
    $hits += ("LINE " + ($i + 1) + " :: " + $l.Trim())
  }
}
$hits | Select-Object -First 600
Write-Output "END_DONE"
