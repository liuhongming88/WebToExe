$f = "app/src/components/kid/KidHome.vue"
$c = Get-Content -Raw $f -ErrorAction SilentlyContinue
$lines = $c -split "`r?`n"
$marks = @(
  "async function trial",
  "function dispatch",
  "fallbackToApi",
  "agent.fallbackToApi",
  "agent.apiFallbackEnabled",
  "kidCompoundNotice",
  "const ok = await",
  "agent.routeAndSend",
  "sendToWeb",
  "begin(",
  "const ok = project.ensureAuto",
  "trialUsed.value",
  "api.getBrainConfig",
  "finalFallback"
)
foreach ($m in $marks) {
  $idx = 0
  while ($idx -lt $lines.Count) {
    $l = $lines[$idx]
    if ($l -match [regex]::Escape($m)) { Write-Output ("MATCH " + ($m) + " @ LINE " + ($idx + 1)) }
    $idx++
  }
}
Write-Output "END_DONE"
