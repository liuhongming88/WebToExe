$files = Get-ChildItem -Recurse app/src -Filter *.vue -ErrorAction SilentlyContinue
$out = @()
foreach ($f in $files) {
  $c = Get-Content -Raw $f.FullName -ErrorAction SilentlyContinue
  if ($null -eq $c) { continue }
  $h = $c | Select-String -Pattern "儿童|专业|开发者|kidmode|Kidmode|kid_mode|KID_MODE|devmode|Devmode|devMode|DevMode|网页AI|webAI|web_ai|WebAi|web ai" -AllMatches -ErrorAction SilentlyContinue
  foreach ($x in $h) { $out += ($f.FullName + " :: LINE " + $x.LineNumber) }
}
$out | Select-Object -First 400
Write-Output "END_VUE_GREP_DONE"
