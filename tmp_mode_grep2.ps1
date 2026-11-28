param(
  [string[]]$Files
)
foreach ($f in $Files) {
  if (-not (Test-Path $f)) { Write-Output ("MISSING " + $f); continue }
  $c = Get-Content -Raw $f -ErrorAction SilentlyContinue
  if ($null -eq $c) { continue }
  $h = $c | Select-String -Pattern "儿童|专业|开发者|kid|Kid|dev|Dev|网页AI|webAI|web_ai|WebAi|web ai|fallback|Fallback|兜底|capture|Capture|抓取|code|Code" -AllMatches -ErrorAction SilentlyContinue
  foreach ($x in $h) { Write-Output ($f + " :: LINE " + $x.LineNumber + " :: " + $x.Line.Trim()) }
}
Write-Output "END_DONE"
