# 由 source/ 下各 SKILL.md 生成 fused/skills-index.json（归一化技能索引）
# 字段：id / name / vendor / source / category / binding / description
# binding: pure-method（纯方法论可直接用） | local-tool（依赖本机脚本/CLI，后续接工具） | vendor-bound（绑定厂商后端/账号，后续替换适配器） | platform-internal（厂商平台内部编排，仅参考流程）
$ErrorActionPreference = 'Stop'
$repo    = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$base    = Join-Path $repo 'docs\agent-fusion'
$srcRoot = Join-Path $base 'source'

function Parse-Fm([string]$path) {
    $lines = Get-Content $path -TotalCount 30 -Encoding UTF8 -ErrorAction SilentlyContinue
    $name=''; $desc=''; $cat=''
    $inFm=$false
    foreach($l in $lines){
        if($l -match '^---\s*$'){ $inFm = -not $inFm; continue }
        if(-not $inFm){ break }
        if($l -match '^name:\s*"?([^\r\n"]+)"?'){ $name=$Matches[1].Trim() }
        elseif($l -match '^category:\s*"?([^\r\n"]+)"?'){ $cat=$Matches[1].Trim() }
        elseif($l -match '^description:\s*>?\s*"?([^\r\n"]*)"?'){ $desc=$Matches[1].Trim() }
    }
    if(-not $desc){ $desc = ($lines | Select-Object -Skip 1 | Select-Object -First 3) -join ' ' }
    [pscustomobject]@{ name=$name; description=$desc; category=$cat }
}

function Get-Binding([string]$rel, [string]$desc) {
    $t = ($rel + ' ' + $desc).ToLower()
    $vendor = '美图|ardot|miora|神火|shenhuo|ai hive|wecom|企微|weixinpay|微信支付|tencent|腾讯文档|xmind|kouzi|buddy积分|互动空间|cloud-service|sites_deploy|recommend-connectors|recommend-experts|expert-manager|skill-library|marketplace-skill-installer|skill-creator|subscription|geo-map-compliance|douyin|抖音'
    $local  = 'gh-cli|novel-review|free-model|deepseek-harness|office-docx|office-excel|presentations|workbuddy-docx|workbuddy-pptx|workbuddy-sheet|tencent-docs|tencent-xmind|local-office|sheetagent|image-retouch|poster-design-studio|aiskill'
    if($t -match $vendor){ return 'vendor-bound' }
    if($t -match $local){ return 'local-tool' }
    return 'pure-method'
}

$index = New-Object System.Collections.Generic.List[object]
Get-ChildItem $srcRoot -Recurse -Filter SKILL.md -Force | ForEach-Object {
    $rel = $_.FullName.Substring($srcRoot.Length+1) -replace '\\','/'
    $vendor = ($rel -split '/')[0]
    $fm = Parse-Fm $_.FullName
    $id = if($fm.name){ $fm.name } else { $_.Directory.Name }
    $index.Add([pscustomobject]@{
        id          = $id
        name        = $fm.name
        vendor      = $vendor
        category    = $fm.category
        binding     = Get-Binding $rel $fm.description
        source      = "source/$rel"
        description = ($fm.description -replace '\s+',' ').Trim().Substring(0, [Math]::Min(220, $fm.description.Trim().Length))
    })
}

$out = [pscustomobject]@{
    version = 1
    generatedAt = (Get-Date).ToString('s')
    note = '融合 Agent 技能索引。binding 为初步归类，模型/工具接入前需逐项复核；vendor-bound 项只迁移方法论，后端适配器后续替换。'
    skills = $index
}
$out | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $base 'fused\skills-index.json') -Encoding utf8
"indexed skills: $($index.Count)"
$index | Group-Object binding | Select-Object Name,Count | Format-Table -AutoSize | Out-String | Write-Output
