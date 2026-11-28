$files = @(
  "app/src/components/common/OnboardingOverlay.vue",
  "app/src/components/layout/Header.vue",
  "app/src/components/layout/MainLayout.vue",
  "app/src/components/layout/TitleBar.vue",
  "app/src/components/TabBar.vue",
  "app/src/components/chat/ConsolePanel.vue",
  "app/src/components/code/ArtifactsPanel.vue",
  "app/src/components/code/CodePreview.vue",
  "app/src/components/common/AutoScavengeBubble.vue",
  "app/src/components/common/FeatureGuide.vue",
  "app/src/components/settings/BuildPanel.vue",
  "app/src/components/settings/AdvancedPanel.vue",
  "app/src/components/skills/SkillDiscoverModal.vue",
  "app/src/components/workbench/FloatingDock.vue",
  "app/src/components/workbench/RightPanel.vue",
  "app/src/components/workbench/RequirementCard.vue",
  "app/src/components/workbench/ModeBubble.vue"
)
foreach ($f in $files) {
  if (-not (Test-Path $f)) { Write-Output ("MISSING " + $f); continue }
  $c = Get-Content -Raw $f -ErrorAction SilentlyContinue
  if ($null -eq $c) { continue }
  $h = $c | Select-String -Pattern "儿童|专业|开发者|kid|Kid|dev|Dev|网页AI|webAI|web_ai|WebAi|web ai|fallback|Fallback|兜底|capture|Capture|抓取|mode|Mode|sessionMode|devmode|kidmode|kid\.enabled|dev\.enabled" -AllMatches -ErrorAction SilentlyContinue
  foreach ($x in $h) { Write-Output ($f + " :: LINE " + $x.LineNumber + " :: " + $x.Line.Trim()) }
}
Write-Output "END_DONE"
