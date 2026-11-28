$f = "app/src/components/layout/MainLayout.vue"
$c = Get-Content -Raw $f -ErrorAction SilentlyContinue
$lines = $c -split "`r?`n"
for ($i = 0; $i -lt $lines.Count; $i++) {
  $l = $lines[$i]
  if ($l -match "kid\.enabled|dev\.enabled|mode\.isBuild|mode\.isChat|KidHome|DevTerminal|runtimeIconMode|<template") {
    Write-Output ("LINE " + ($i + 1) + " :: " + $l.Trim())
  }
}
Write-Output "END_DONE"
