# 三家厂商 Agent 资产抽取脚本（prompt / 技能 / 规则 / 记忆层；不含模型与运行产物）
# 来源：Trae CN (.trae-cn) / Qoder CN (.qoder-cn) / WorkBuddy (.workbuddy)
# 输出：docs/agent-fusion/source/<vendor>/... + manifest.json
# 规则：剔除会话日志、工具结果、缓存、二进制、node_modules、第三方许可、旧版本快照；
#       WorkBuddy 内置插件只保留最新版本目录与 prompt 层文件（md/mdx/json/txt）。
$ErrorActionPreference = 'Stop'

$repo    = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$base    = Join-Path $repo 'docs\agent-fusion'
$outRoot = Join-Path $base  'source'
$uhome   = $env:USERPROFILE

# ---- 排除规则 ----
$excludeDirRegex = 'node_modules|runtime|bin$|tool-results|projects|tmp|sessions|work$|attachments|logs|file-history|shell-snapshots|worktrees|snapshots|modify_backup_v2|graphify-out|dist|CodeCache|mcp-output|toolcall-output|\.in_use|prebuilds'
$excludeExt      = @('.map','.tsbuildinfo','.ttf','.exe','.dll','.node','.orphaned_at','.bak','.db','.sqlite','.sqlite3','.zip','.7z','.npy','.mp4','.gif','.wav','.sys','.qmsig','.sh')
# WorkBuddy 内置插件：本轮只抽 prompt 层，代码运行时不拷贝
$wbCodeExt       = @('.py','.js','.mjs','.cjs','.ts','.wxml','.wxss','.css','.html','.jsx','.tsx','.ps1')

$manifest = New-Object System.Collections.Generic.List[object]

function Test-Excluded([string]$full) {
    foreach ($e in $excludeExt) { if ($full.ToLower().EndsWith($e)) { return $true } }
    if ($full -match 'THIRD_PARTY_NOTICES') { return $true }
    foreach ($seg in ($full -split '\\')) {
        if ($seg -match $excludeDirRegex) { return $true }
    }
    return $false
}

function Copy-Asset([string]$vendor, [string]$kind, [string]$src, [string]$destRel, [switch]$SkipCodeExt) {
    if (-not (Test-Path $src)) { return }
    $item = Get-Item $src -Force
    if ($item.PSIsContainer) {
        $files = Get-ChildItem $src -Recurse -File -Force -ErrorAction SilentlyContinue
    } else {
        $files = @($item)
    }
    foreach ($f in $files) {
        if (Test-Excluded $f.FullName) { continue }
        if ($SkipCodeExt -and ($wbCodeExt -contains $f.Extension.ToLower())) { continue }
        if ($SkipCodeExt -and ($f.FullName -split '\\') -contains 'scripts') { continue }
        $rel = $f.FullName.Substring($src.Length).TrimStart('\')
        $dest = Join-Path $outRoot (Join-Path $destRel $rel)
        New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
        Copy-Item $f.FullName $dest -Force
        $manifest.Add([pscustomobject]@{
            vendor = $vendor; kind = $kind
            source = $f.FullName
            dest   = ("source/" + (Join-Path $destRel $rel) -replace '\\','/')
            bytes  = $f.Length
            status = 'copied'
        })
    }
}

# ---- 1. Trae CN ----
Copy-Asset 'trae-cn' 'skill'        "$uhome\.trae-cn\skills"        'trae-cn/skills'
Copy-Asset 'trae-cn' 'builtin-skill' "$uhome\.trae-cn\builtin_skills" 'trae-cn/builtin-skills' -SkipCodeExt
Copy-Asset 'trae-cn' 'prompt'      "$uhome\.trae-cn\builtin_skills\TRAE-generate-mini-app\prompts" 'trae-cn/prompts'
Copy-Asset 'trae-cn' 'memory'      "$uhome\.trae-cn\memory"        'trae-cn/memory'

# ---- 2. Qoder CN ----
Copy-Asset 'qoder-cn' 'skill'       "$uhome\.qoder-cn\skills"       'qoder-cn/skills'
Copy-Asset 'qoder-cn' 'agent'        "$uhome\.qoder-cn\agents"       'qoder-cn/agents'
Copy-Asset 'qoder-cn' 'memory'      "$uhome\.qoder-cn\memory"        'qoder-cn/memory'
# 市场插件：只抽 skills/ 下的提示词与 README/说明，不抽 runtime/node_modules
$mkt = "$uhome\.qoder-cn\plugins\cache\qoder-marketplace"
if (Test-Path $mkt) {
    Get-ChildItem $mkt -Directory -Force | ForEach-Object {
        $plugin = $_.Name
        Get-ChildItem $_.FullName -Directory -Force | ForEach-Object {
            $ver = $_.Name
            $skillDir = Join-Path $_.FullName 'skills'
            if (Test-Path $skillDir) {
                Copy-Asset 'qoder-cn' 'marketplace-skill' $skillDir "qoder-cn/marketplace/$plugin/$ver/skills"
            }
            Get-ChildItem $_.FullName -File -Force | Where-Object { $_.Extension -in '.md','.txt' } | ForEach-Object {
                $dest = Join-Path $outRoot "qoder-cn/marketplace/$plugin/$ver"
                New-Item -ItemType Directory -Force -Path $dest | Out-Null
                Copy-Item $_.FullName (Join-Path $dest $_.Name) -Force
                $manifest.Add([pscustomobject]@{ vendor='qoder-cn'; kind='marketplace-readme'; source=$_.FullName; dest=("source/qoder-cn/marketplace/$plugin/$ver/$($_.Name)" -replace '\\','/'); bytes=$_.Length; status='copied' })
            }
        }
    }
}

# ---- 3. WorkBuddy ----
Copy-Asset 'workbuddy' 'skill'       "$uhome\.workbuddy\skills"      'workbuddy/skills'
Copy-Asset 'workbuddy' 'memory'      "$uhome\.workbuddy\memory"      'workbuddy/memory'
# 内置插件：每个插件只取最新版本目录，只抽 prompt 层
$wbBuiltin = "$uhome\.workbuddy\plugins\cache\workbuddy-builtin"
if (Test-Path $wbBuiltin) {
    Get-ChildItem $wbBuiltin -Directory -Force | ForEach-Object {
        $plugin = $_.Name
        $vers = Get-ChildItem $_.FullName -Directory -Force | Sort-Object Name
        if (-not $vers) { return }
        $latest = $vers[-1]
        Copy-Asset 'workbuddy' 'builtin-fragment' $latest.FullName "workbuddy/builtin-fragments/$plugin/$($latest.Name)" -SkipCodeExt
    }
}

# ---- 3.5 共享规范技能库（六处 junction 的共同真身：.agents\skills）----
Copy-Asset 'shared' 'canonical-skill' "$uhome\.agents\skills" 'shared/skills'

# ---- 4. 跨目录重复技能登记（junction 副本）：只记录不拷贝，供后续去重判定 ----
$legacyRoots = @(
    "$uhome\.trae\skills", "$uhome\.qoder\skills",
    "$uhome\.codebuddy\skills", "$uhome\.openclaw\skills"
)
foreach ($lr in $legacyRoots) {
    if (-not (Test-Path $lr)) { continue }
    Get-ChildItem $lr -Directory -Force | ForEach-Object {
        $sk = $_.Name
        $tgt = (Get-Item $_.FullName -Force).Target
    Get-ChildItem $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
            $manifest.Add([pscustomobject]@{
                vendor = 'legacy-duplicate'; kind = 'duplicate-source'
                source = $_.FullName
                dest   = "(not copied; junction -> $tgt)"
                bytes  = $_.Length; status = 'duplicate'
            })
        }
    }
}

# ---- 写清单 ----
$manifest | Sort-Object vendor, kind, dest | ConvertTo-Json -Depth 4 |
    Set-Content (Join-Path $base 'manifest.json') -Encoding utf8

$copied = $manifest | Where-Object status -eq 'copied'
$dup    = $manifest | Where-Object status -eq 'duplicate'
"copied files : $($copied.Count)"
"duplicate reg : $($dup.Count)"
"copied bytes  : $(($copied | Measure-Object bytes -Sum).Sum)"
"manifest      : docs/agent-fusion/manifest.json"
