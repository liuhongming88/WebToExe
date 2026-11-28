$files = @("app/src/components/workbench/FloatingDock.vue","app/src/components/layout/Header.vue","app/src/components/layout/MainLayout.vue","app/src/components/layout/TitleBar.vue","app/src/components/kid/KidHome.vue","app/src/components/dev/DevTerminal.vue","app/src/components/workbench/RightPanel.vue","app/src/components/common/OnboardingOverlay.vue","app/src/views/SettingsView.vue","app/src/components/chat/ConsolePanel.vue","app/src/components/code/CodePreview.vue")
foreach ($f in $files) {
  if (-not (Test-Path $f)) { Write-Output ("MISSING " + $f); continue }
  $c = Get-Content -Raw $f -ErrorAction SilentlyContinue
  if ($null -eq $c) { continue }
  $h = $c | Select-String -Pattern "ModeSwitch" -ErrorAction SilentlyContinue
  foreach ($x in $h) { Write-Output ($f + " :: LINE " + $x.LineNumber) }
}
Write-Output "END_DONE"
