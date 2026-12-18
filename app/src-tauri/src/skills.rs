//! 技能系统：把写死在代码里的 Prompt 约束抽离为 %APPDATA%/WebToExeLhm/skills/ 下的 md 文件。
//!
//! - 首次启动自动内置 cpp_console.md（纯控制台）与 cpp_gui.md（Win32 GUI）两个技能；
//! - 用户可在该目录自由增删 .md 文件，前端下拉框实时列出；
//! - 选中技能后，其内容被拼接到系统协议最前方，实现「不换代码、只换技能」的 Prompt 切换。

use serde::Serialize;

mod builtin_docs;
use builtin_docs::*;

/// 技能元信息（文件名即技能 id，不含扩展名）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMeta {
    pub name: String,
    /// 展示标题：取 md 文件第一行 `# xxx`，取不到则用文件名
    pub title: String,
    pub bytes: usize,
    /// 目标语言：python / cpp。文件名以 python 开头的技能视为 Python 技能，
    /// 决定 write_code 落盘文件名与构建流水线。
    pub language: String,
    /// 技能包描述（manifest.json 的 description；散装 md 为空串）
    pub description: String,
    /// 技能包版本（manifest.json 的 version；散装 md 为空串）
    pub version: String,
    /// 是否为 zip 技能包安装的（skills/<id>/ 目录）；散装 md 为 false
    pub packaged: bool,
    /// 角色身份（如「资深 C++ 工程师」；散装 md / 旧技能包为空串 = 普通技能）
    pub role: String,
    /// 工作流 SOP（如「1.分析需求 -> 2.设计结构 -> 3.输出代码 -> 4.自查防秒退」）
    pub workflow: String,
    /// 交付标准（如「代码必须一次性编译通过」；修复闭环会带回给 AI）
    pub success_metrics: String,
    /// 技能触发权限位：manual = 仅人工点名/总控编排；auto = 模型可自行触发；both = 两者皆可。
    /// 缺省 "both"（旧技能包不写此字段也能解析，向后兼容）。
    pub invocation: String,
}

/// 技能包清单（zip 根部的 manifest.json）。
/// role / workflow / success_metrics 为「角色智能体」扩展字段：
/// 缺省为空串，旧技能包不写这三个字段也能正常解析。
#[derive(Debug, serde::Deserialize, serde::Serialize)]
pub struct SkillManifest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_language")]
    pub language: String,
    /// 角色身份（可选）
    #[serde(default)]
    pub role: String,
    /// 工作流 SOP（可选）
    #[serde(default)]
    pub workflow: String,
    /// 交付标准（可选）
    #[serde(default)]
    pub success_metrics: String,
    /// 技能触发权限位（可选）：manual / auto / both，缺省 both（向后兼容）
    #[serde(default = "default_invocation")]
    pub invocation: String,
}

fn default_language() -> String {
    "cpp".to_string()
}

fn default_invocation() -> String {
    "both".to_string()
}

/// 单技能 prompt.md 大小红线：1MB（超出大概率是打包错误的仓库内容）
const MAX_SKILL_BYTES: u64 = 1024 * 1024;

/// 技能 id 白名单：仅字母数字 / _ / -，杜绝路径穿越与怪异目录名
fn valid_skill_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-')
}

/// 无 manifest.json 时按目录名合成清单：Gitee 仓库 zip 常是 repo-master/prompt.md，
/// 剥掉 -master / -main 后缀得到技能 id，非法字符一律折成连字符。
fn synthesize_manifest(prefix: &str) -> SkillManifest {
    let dir = prefix.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    let dir = dir
        .strip_suffix("-master")
        .or_else(|| dir.strip_suffix("-main"))
        .unwrap_or(dir);
    let mut id: String = dir
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    id = id.trim_matches('-').to_string();
    if id.is_empty() || id.len() > 64 {
        id = "gitee-skill".to_string();
    }
    SkillManifest {
        name: id.clone(),
        id,
        version: String::new(),
        description: String::new(),
        language: default_language(),
        role: String::new(),
        workflow: String::new(),
        success_metrics: String::new(),
        invocation: default_invocation(),
    }
}

/// 技能语言归一化：html（H5 套壳 APK / WebView exe）/ python / cpp。
/// 散装 md 按文件名前缀识别；技能包按 manifest.language 识别。
fn normalize_language(raw: &str) -> String {
    let r = raw.to_ascii_lowercase();
    if r.starts_with("python") {
        "python".to_string()
    } else if r.starts_with("mobile")
        || r.starts_with("html")
        // Logo 设计：交付「预览页 + 内嵌纯矢量 SVG」，走 html（web_exe 套壳出 exe）
        || r.starts_with("logo")
        || r.starts_with("kid")
        || r.starts_with("css")
        || r.starts_with("svg")
        || r.starts_with("gsap")
        // V9.6 海报/视觉设计：单文件 HTML 版式，走 html（web_exe 套壳出 exe）
        || r.starts_with("poster")
        || r.contains("dashboard")
        || r.contains("大屏")
        || r.contains("animation")
        || r.contains("explainer")
        || r.contains("anatomy")
    {
        "html".to_string()
    } else {
        "cpp".to_string()
    }
}

/// 内置技能名（不可卸载）
const BUILTIN_SKILLS: [&str; 54] = [
    "cpp_console",
    "cpp_console_utf8",
    "cpp_gui",
    "cpp_gui_beautifier",
    "cpp_qt",
    "python",
    "mobile_web",
    "bigdata_dashboard",
    "kid_game_ui",
    // V8.1 纯代码技能接入（刘总评估：只接入 HTML/CSS/SVG 纯代码，不接强依赖付费 API 的技能）
    "css_animation",
    "gsap_explainer",
    "svg_anatomy",
    // V8.5 知识技能：书籍/文档 → Agent Skill（不产出可执行代码，走开发者模式知识通道）
    "book_to_skill",
    // V8.5 效率工具路由：Everything / Upscayl / Tailscale / Obsidian 等
    "windows_toolbox",
    // V8.5 知识工作：中文 Markdown 写作与排版规范
    "knowledge-work-md",
    // V8.5 内置工具技能：yt-dlp 音视频获取与解析（搜/下/字幕/transcript/元数据/评论）
    "yt_dlp_downloader",
    // 视频翻译/配音/字幕（pyVideoTrans 外部工具）：识别→翻译→配音→对齐→合成，CLI 无人值守
    "video_translate",
    // 视频逆向拆解/复刻（rea-video 外部工具）：逐镜头判定实拍/AI/3D/代码，输出 VIDEO.md + 复刻配方
    "video_reverse_engineer",
    // 代码驱动视频生产（OpenCut 外部工具）：TS 时间线 + 字级字幕 + Remotion 渲染，CLI 无人值守
    "opencut_production",
    // 界面材质设计：八种可渲染材质 + CSS 参数，UI 任务自动挂载
    "html_material_design",
    // Logo 设计：标志类任务自动挂载（先定方向 → 纯黑 / 小尺寸验证 → 纯矢量 SVG 四套变体）
    "logo_design",
    // V9.6 海报/视觉设计：海报、宣传单、易拉宝、主视觉、名片等 → A4 印刷级单文件 HTML
    "poster_design",
    // 游戏开发路由：79 个引擎/学科技能（skills/gamedev/）+ 指纹表 + 版本基线，
    // 命中游戏开发任务时只加载 2–3 个技能，具体正文走 load_tool / [技能:<id>]
    "gamedev_router",
    // 工程流程路由：11 个工程纪律技能（skills/eng/）+ 任务指纹表，
    // 命中写码/修Bug/评审/安全/架构/验收类任务时只加载 1–3 个，正文走 load_tool / [技能:<id>]
    "eng_router",
    // 短剧/漫剧三功能：写剧本 / 分镜+视频提示词 / 图生视频提示词（功能非知识库）
    "short_drama_script",
    "short_drama_storyboard",
    "short_drama_img2video",
    // 短剧生产流程组织（吸收 Toonflow 闭环）：策划→出片串起 + 资产统一管理 + 逐集验收
    "short_drama_production",
    // 竞品拆解 / 从零自研（复刻技能剔除「换皮洗白」后的合规能力）
    "competitor_analysis",
    "build_from_scratch",
    // V9.2 文档工作技能：PPT / Word / Excel 制作（COM 直控 WPS）+ PDF 合并（pypdf）
    "ppt_maker",
    "word_maker",
    "excel_toolbox",
    "pdf_merge",
    // V9.3 设计工作技能：CDR 排版（Python COM）/ Illustrator 矢量（COM）/ Photoshop 图像（JSX）
    "cdr_design",
    "ai_design",
    "ps_design",
    // V9.4 外部引擎：OpenMotion 视频工作室（不内置运行时，走 MCP 工具桥）
    "openmotion_video",
    // V9.4 最小改动纪律：改代码前划范围、六级阶梯、never-cut 白名单、末尾披露
    "ponytail_lazy",
    // V9.4 Seedance 视频提示词导演工艺（seedance-2.0 Skill OS 蒸馏改写版，只取功能不装原包）
    "seedance_director",
    // V9.4 UI 设计智能（ui-ux-pro-max-skill 蒸馏改写版：行业→设计系统映射 + UX 清单）
    "ui_design_intelligence",
    // V9.5 设计令牌：先定配色/字体/间距/圆角/阴影再写码（design_token）
    "design_token",
    // V9.5 前端艺术指导：构图优先、图像主导、反模板与 AI 味（frontend_skill）
    "frontend_skill",
    // V9.4 PDF 公式保留翻译（pdf2zh 蒸馏工具技能：AGPL 只子进程调用，接本机网关）
    "pdf_math_translate",
    // V9.2 思维协作技能包：10 个「让 AI 从实习生变合伙人」对话角色/思考框架技能
    "thinking_partner",
    "brutal_critic",
    "reverse_engineer",
    "expert_simulator",
    "decision_analyst",
    "opportunity_finder",
    "learning_accelerator",
    "systems_builder",
    "knowledge_extractor",
    "strategic_advisor",
];




















// V8.5 知识工作：中文 Markdown 写作与排版规范（中文化）

pub(crate) fn skills_dir() -> std::path::PathBuf {
    #[cfg(test)]
    if let Some(p) = TEST_SKILLS_DIR.with(|c| c.borrow().clone()) {
        return p;
    }
    crate::toolchain::manager::app_data_root().join("skills")
}

#[cfg(test)]
thread_local! {
    /// 体检#10：测试隔离技能目录（线程级，并行用例互不串扰），
    /// 杜绝跑测试写脏用户真实技能库的产品级事故。
    static TEST_SKILLS_DIR: std::cell::RefCell<Option<std::path::PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn set_test_skills_dir(p: std::path::PathBuf) {
    TEST_SKILLS_DIR.with(|c| *c.borrow_mut() = Some(p));
}

/// 外部通用技能根目录（只读）：对齐各主流 agent 共用的 `~/.agents/skills` 约定，
/// 并兼容各 harness 私有目录。
///
/// 设计原则（最小爆炸半径边界）：
/// - **只读**：平台只读取这些目录作为技能来源，绝不写入 / 卸载 / 升级用户其它 agent 的技能；
/// - **主目录优先**：`~/.agents/skills` 是跨 harness 通用落点，排第一；
/// - **可关闭**：环境变量 `WTE_EXTERNAL_SKILLS=0` 可整体关闭（默认开启）。
///
/// Windows 下 `~` = `%USERPROFILE%`（dirs::home_dir），支持 OneDrive 重定向后的真实 home。
fn external_skills_dirs() -> Vec<std::path::PathBuf> {
    if std::env::var("WTE_EXTERNAL_SKILLS").ok().as_deref() == Some("0") {
        return Vec::new();
    }
    let mut roots: Vec<std::path::PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        roots.extend(
            [
                ".agents/skills",   // 跨 harness 通用软链目标
                ".claude/skills",   // Claude Code 私有
                ".codex/skills",    // Codex 私有
                ".pi/agent/skills", // Pi
            ]
            .iter()
            .map(|rel| home.join(rel))
            .filter(|p| p.is_dir()),
        );
    }
    // 用户显式关联的本地技能根目录（如桌面 SKILL 专家库）：只读合并，实时随源目录更新。
    // 放在 home 约定目录之后：同名技能以跨 harness 通用目录为先，用户关联目录兜底。
    for p in user_skill_roots() {
        if !roots.contains(&p) {
            roots.push(p);
        }
    }
    roots
}

/// 用户关联技能根目录的持久化文件：skills/skill_roots.json（绝对路径字符串数组）。
/// 放在 skills_dir 内：get_skills 只认 .md 与技能包目录，json 不会被误当技能。
fn skill_roots_file() -> std::path::PathBuf {
    skills_dir().join("skill_roots.json")
}

/// 读用户关联根目录（容错：文件不存在 / 解析失败一律返回空，绝不 panic）。
fn user_skill_roots() -> Vec<std::path::PathBuf> {
    let Ok(body) = std::fs::read_to_string(skill_roots_file()) else {
        return Vec::new();
    };
    let Ok(arr) = serde_json::from_str::<Vec<String>>(&body) else {
        return Vec::new();
    };
    arr.into_iter()
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_dir())
        .collect()
}

/// 写用户关联根目录（原子写：先写临时文件再 rename，避免半截 JSON）。
fn write_user_skill_roots(roots: &[std::path::PathBuf]) -> Result<(), crate::error::AppError> {
    use crate::error::AppError;
    let dir = skills_dir();
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let list: Vec<String> = roots
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    let body = serde_json::to_string_pretty(&list)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let tmp = dir.join("skill_roots.json.tmp");
    std::fs::write(&tmp, body).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::rename(&tmp, skill_roots_file())
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(())
}

/// 列出用户关联的本地技能根目录（绝对路径）。
#[tauri::command]
pub async fn list_skill_roots() -> Result<Vec<String>, crate::error::AppError> {
    Ok(user_skill_roots()
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect())
}

/// 同步版注册：供安装流程等非 tauri 上下文的后台线程调用。
/// 返回 true 表示新写入，false 表示此前已注册。
pub(crate) fn register_skill_root_sync(
    path: &std::path::Path,
) -> Result<bool, crate::error::AppError> {
    use crate::error::AppError;
    if !path.is_dir() {
        return Err(AppError::new("SKILL_ROOT_INVALID", "所选路径不是已存在的目录"));
    }
    let mut roots = user_skill_roots();
    if roots.iter().any(|r| r == path) {
        return Ok(false);
    }
    roots.push(path.to_path_buf());
    write_user_skill_roots(&roots)?;
    Ok(true)
}

/// 查询某个目录是否已作为技能根注册。
pub(crate) fn is_skill_root_registered(path: &std::path::Path) -> bool {
    user_skill_roots().iter().any(|r| r == path)
}

/// 关联一个本地技能根目录（只读扫描其下 <dir>/SKILL.md 技能包，绝不写回源目录）。
/// 校验：必须是已存在的目录；去重后落盘，返回最新列表。
#[tauri::command]
pub async fn add_skill_root(path: String) -> Result<Vec<String>, crate::error::AppError> {
    use crate::error::AppError;
    let p = std::path::PathBuf::from(path.trim());
    if !p.is_dir() {
        return Err(AppError::new("SKILL_ROOT_INVALID", "所选路径不是已存在的目录"));
    }
    let mut roots = user_skill_roots();
    if !roots.contains(&p) {
        roots.push(p);
        write_user_skill_roots(&roots)?;
    }
    Ok(roots.into_iter().map(|r| r.to_string_lossy().to_string()).collect())
}

/// 取消关联一个本地技能根目录（只删关联记录，不动源目录里的任何文件）。
#[tauri::command]
pub async fn remove_skill_root(path: String) -> Result<Vec<String>, crate::error::AppError> {
    let p = std::path::PathBuf::from(path.trim());
    let mut roots = user_skill_roots();
    let before = roots.len();
    roots.retain(|r| r != &p);
    if roots.len() != before {
        write_user_skill_roots(&roots)?;
    }
    Ok(roots.into_iter().map(|r| r.to_string_lossy().to_string()).collect())
}

/// `SKILL.md` frontmatter 的四个标量：路由用的 name/description，
/// 扩展中心卡片用的 displayName / version（`metadata:` 块内的同名字段也认）。
/// 只解析不做 schema 校验：外部包千奇百怪，解析失败一律回落空串。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SkillFrontmatter {
    pub name: String,
    pub description: String,
    pub display_name: String,
    pub version: String,
}

/// 抽 `SKILL.md` 的 YAML frontmatter。
/// 不引 serde_yaml 依赖：只需四个标量，手工解析足够（值支持单/双引号）。
///
/// 为什么连 `metadata:` 块一起认：agentskills 规范里展示名与版本常写成
/// `metadata: { displayName, version }`（如 dev-expert-pro 包），
/// 只认顶层会把「编程专家 Pro / 1.1.0」丢掉，卡片上只剩目录名。
pub(crate) fn parse_skill_frontmatter_meta(body: &str) -> SkillFrontmatter {
    let mut fm = SkillFrontmatter::default();
    let mut lines = body.lines().peekable();
    // 只认文件开头的 frontmatter
    if lines.peek().map(|l| l.trim()) != Some("---") {
        return fm;
    }
    lines.next();
    let mut in_meta = false;
    while let Some(line) = lines.next() {
        let t = line.trim();
        if t == "---" {
            break;
        }
        // metadata 块：遇到非缩进的键即结束（顶格 name/description 在后）
        if !in_meta {
            if t == "metadata:" {
                in_meta = true;
                continue;
            }
        } else if !line.starts_with(' ') && !line.starts_with('\t') && !t.is_empty() {
            in_meta = false;
            if t == "metadata:" {
                in_meta = true;
                continue;
            }
        }
        let Some((key, raw_value)) = t.split_once(':') else { continue };
        let key = key.trim();
        let value = raw_value.trim();
        let slot = match key {
            "name" => Some(&mut fm.name),
            "description" => Some(&mut fm.description),
            "displayName" | "display_name" => Some(&mut fm.display_name),
            "version" => Some(&mut fm.version),
            _ => None,
        };
        let Some(slot) = slot else { continue };
        // YAML 块标量：`>`（折叠，多行合一行）或 `|`（字面，保留换行），
        // 可带 `-`/`+` 截尾修饰符（如 `>-` / `|+`）。子技能仓库大量用 `description: >`，
        // 只认单行会把 gamedev 技能描述解析成字面量 `>`，丢光真实描述（大脑评分靠它）。
        let is_folded = value == ">" || value == ">-" || value == ">+";
        let is_literal = value == "|" || value == "|-" || value == "|+";
        if is_folded || is_literal {
            let mut collected: Vec<String> = Vec::new();
            while let Some(&next) = lines.peek() {
                let nt = next.trim();
                if nt.is_empty() {
                    // 块内空行：折叠→空格、字面→换行；收尾由 trim 兜掉
                    collected.push(String::new());
                    lines.next();
                    continue;
                }
                // 块内容必须比顶层键缩进（空格/tab 开头）；顶格键即块结束
                if next.starts_with(' ') || next.starts_with('\t') {
                    collected.push(next.trim_start().to_string());
                    lines.next();
                    continue;
                }
                break;
            }
            if slot.is_empty() {
                let joined = if is_literal {
                    collected.join("\n")
                } else {
                    collected.join(" ")
                };
                *slot = joined.trim().to_string();
            }
        } else {
            let v = value
                .trim_matches('"')
                .trim_matches('\'')
                .trim()
                .to_string();
            if slot.is_empty() && !v.is_empty() {
                *slot = v;
            }
        }
    }
    fm
}

/// 兼容旧调用点：只要 name / description 时用它，行为与旧版一致。
#[allow(dead_code)] // 旧调用点已迁移到 parse_skill_frontmatter_meta，保留以免技能解析口径分叉
fn parse_skill_frontmatter(body: &str) -> (String, String) {
    let fm = parse_skill_frontmatter_meta(body);
    (fm.name, fm.description)
}

/// 外部技能 id 前缀：与本地 `<id>.md` / `<id>/prompt.md` 命名空间硬隔离，
/// 防止用户 `~/.agents/skills/foo` 覆盖平台内置或本地同名技能。
/// read_skill / uninstall_skill 见到此前缀会走只读外部解析分支。
const EXTERNAL_SKILL_PREFIX: &str = "ext__";

/// 扫描一个外部技能根目录：约定每个技能是 `<root>/<dir>/SKILL.md`（agentskills 规范），
/// 同时兼容 `<root>/<dir>/prompt.md`；标题/描述取 frontmatter，语言按目录名归一化。
/// 跳过超过 1MB 的 SKILL.md（防止把整个仓库当技能读进 prompt）。
fn scan_external_skills_root(root: &std::path::Path, out: &mut Vec<SkillMeta>, seen: &mut std::collections::HashSet<String>) {
    let Ok(rd) = std::fs::read_dir(root) else {
        return;
    };
    for ent in rd.flatten() {
        let dir = ent.path();
        if !dir.is_dir() {
            continue;
        }
        let raw_name = match dir.file_name().and_then(|s| s.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        // agentskills 目录名可能是 "my-skill"，转成合法技能 id
        let normalized = raw_name
            .chars()
            .map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
            .collect::<String>();
        if !valid_skill_id(&normalized) {
            continue;
        }
        let skill_md = dir.join("SKILL.md");
        let prompt_md = dir.join("prompt.md");
        let body_path = if skill_md.is_file() {
            skill_md
        } else if prompt_md.is_file() {
            prompt_md
        } else {
            continue;
        };
        let Ok(meta) = std::fs::metadata(&body_path) else {
            continue;
        };
        if meta.len() > MAX_SKILL_BYTES {
            continue;
        }
        let body = std::fs::read_to_string(&body_path).unwrap_or_default();
        if body.trim().is_empty() {
            continue;
        }
        let meta = parse_skill_frontmatter_meta(&body);
        let id = format!("{EXTERNAL_SKILL_PREFIX}{normalized}");
        if !seen.insert(id.clone()) {
            continue; // 更高优先级目录里已有同名技能
        }
        let title = if !meta.display_name.is_empty() {
            meta.display_name
        } else if !meta.name.is_empty() {
            meta.name
        } else {
            body.lines()
                .find(|l| l.trim_start().starts_with('#'))
                .map(|l| l.trim_start().trim_start_matches('#').trim().to_string())
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| raw_name.clone())
        };
        out.push(SkillMeta {
            name: id,
            title,
            bytes: body.len(),
            language: normalize_language(&normalized),
            description: meta.description,
            version: meta.version,
            packaged: true,
            role: String::new(),
            workflow: String::new(),
            success_metrics: String::new(),
            invocation: "both".to_string(),
        });
    }
}

// V8.5 内置工具技能：yt-dlp 音视频获取与解析（标准 SKILL.md 形态）
// 覆盖基础能力（仅下载视频/音频/字幕/画质/403）之外的解析链路：搜视频/元数据/评论/clean transcript/AI 摘要版，
// 这些命令原本是 kevinwatt/yt-dlp-mcp 的 10 个 ytdlp_ 工具做的事——这里用 yt-dlp 本体命令收敛进一个 skill，零新增依赖。

// V9.2 文档工作技能：PPT 演示文稿制作（COM 直控本机 WPS 演示 KWPP，零第三方库零下载）

// V9.2 文档工作技能：Word 文档制作（COM 直控本机 WPS 文字 KWPS，零第三方库零下载）

// V9.2 文档工作技能：Excel 表格制作（COM 直控本机 WPS 表格 KET，零第三方库零下载）

// V9.2 文档工作技能：PDF 合并与处理（pypdf BSD 许可，无商业红线；唯一需要 pip 安装的库）

/// 列出所有外部只读技能：按 external_skills_dirs 顺序，先到先得去重。
fn external_skills() -> Vec<SkillMeta> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for root in external_skills_dirs() {
        scan_external_skills_root(&root, &mut out, &mut seen);
    }
    out
}

/// 游戏开发路由技能（原创中文正文，来自 resources/gamedev/_router.md）：
/// 引擎指纹表 + 版本基线 + 79 个技能索引 + 加载规则（只加载 2–3 个）。
/// 正文单独放文件而不是内联常量，便于后续按上游 v2.x 更新索引。

/// 工程流程路由技能（原创中文正文，来自 resources/eng/_router.md）：
/// 任务指纹表 + 11 个工程纪律技能索引 + 加载规则（只加载 1–3 个）。
/// 包体在 skills/eng/<id>/SKILL.md，由 eng_skills::ensure_eng_skills() 释放。

// ===== 短剧/漫剧三功能（只留功能，不留第三方知识库；输入触发自动挂载）=====




// ===== 竞品/自研两功能（复刻技能剔除「换皮洗白」后的合规能力）=====



// V9.3 设计工作技能：CorelDRAW 排版（Python pywin32 直控；PowerShell COM 在 CDR 上有 SaveAs 绑定坑，实测不能用）

// V9.3 设计工作技能：Illustrator 矢量设计（PowerShell COM 直控，实测可用）

// V9.4 外部引擎技能：OpenMotion 视频工作室（本平台不内置其运行时，走 MCP Hub 工具桥）

// V9.4 最小改动纪律（源自 DietrichGebert/ponytail 的 SKILL.md，按本平台工具链改写：
// 只保留行为约束，不引入它的 hooks / band / 插件分发层）

// V9.3 设计工作技能：Photoshop 图像处理（JSX 脚本；PS 的 COM 只能开/关文件、跑动作，精细操作用 JSX）

// ===== Seedance 视频提示词导演工艺（蒸馏改写版）=====
// 来源：Emily2040/seedance-2.0 Skill OS v6.7.0（MIT）。只取工艺、不装原包：
// 原包是路由型多文件包（根 SKILL.md 全是相对链接，read_skill 读不到子文件），
// 这里把 direct-for-the-model / shot-table / directors-read / multishot-grammar /
// prompt-short / moderation-prescreen / sequence 不变量蒸馏成单文件中文执行版。

// ===== UI 设计智能（行业→设计系统映射 + 交付前 UX 清单）=====
// 来源：nextlevelbuilder/ui-ux-pro-max-skill（MIT）。只蒸馏功能不装原包：
// 原包是 Python 检索引擎 + 全量 CSV，这里从 colors/typography/ux-guidelines 三份
// CSV 取真实数据行，改写成平台中文执行版；材质参数仍归 html_material_design。




/// 内置技能版本号：升级内置技能（如 cpp_gui 加视觉质量层）时 +1，
/// ensure_default_skills 会把旧标记/无标记的内置文件升级到当前版，自定义内容备份保留。
const BUILTIN_SKILL_VERSION: u32 = 23;
const BUILTIN_MARKER_PREFIX: &str = "<!-- wte-builtin:v";

fn builtin_marker() -> String {
    format!("{BUILTIN_MARKER_PREFIX}{BUILTIN_SKILL_VERSION} -->\n")
}

/// 解析文件头部内置标记的版本号；无标记返回 None（旧版内置或用户自定义）。
fn existing_builtin_version(content: &str) -> Option<u32> {
    let rest = content.trim_start().strip_prefix(BUILTIN_MARKER_PREFIX)?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

/// 启动时确保技能目录存在并写入内置技能；内置文件带版本标记：
/// - 不存在 → 写入当前版
/// - 头部标记版本低于当前 → 覆盖升级（旧内容备份为 `<file>.user-bak-<ts>.md`，绝不静默丢用户修改）
/// - 头部标记已是当前版 → 不动（保留用户对内置技能的微调）
/// - 无标记（历史上第一版内置就没写标记）→ 备份后升级，一次性把存量用户带上来
pub fn ensure_default_skills() {
    let dir = skills_dir();
    let _ = std::fs::create_dir_all(&dir);
    for (file, body) in [
        ("cpp_console.md", CPP_CONSOLE_MD),
        ("cpp_console_utf8.md", CPP_CONSOLE_UTF8_MD),
        ("cpp_gui.md", CPP_GUI_MD),
        ("cpp_gui_beautifier.md", CPP_GUI_BEAUTIFIER_MD),
        ("cpp_qt.md", CPP_QT_MD),
        ("python.md", PYTHON_MD),
        ("mobile_web.md", MOBILE_WEB_MD),
        ("bigdata_dashboard.md", BIGDATA_DASHBOARD_MD),
        ("kid_game_ui.md", KID_GAME_UI_MD),
        ("css_animation.md", CSS_ANIMATION_MD),
        ("gsap_explainer.md", GSAP_EXPLAINER_MD),
        ("svg_anatomy.md", SVG_ANATOMY_MD),
        // 界面材质设计：UI 任务自动挂载，也可在技能库手动选择 / @html_material_design
        ("html_material_design.md", HTML_MATERIAL_DESIGN_MD),
        // Logo 设计：标志类任务自动挂载，也可在技能库手动选择 / @logo_design
        ("logo_design.md", LOGO_DESIGN_MD),
        // V8.5 新领域分类（高星 GitHub 模板参考）
        ("rust_web3.md", RUST_WEB3_MD),
        ("go_backend.md", GO_BACKEND_MD),
        ("embedded_c.md", EMBEDDED_C_MD),
        ("book_to_skill.md", BOOK_TO_SKILL_MD),
        ("windows_toolbox.md", WINDOWS_TOOLBOX_MD),
        // V8.5 知识工作：中文 Markdown 规范（首次启动即写入，新用户技能库不为空）
        ("knowledge-work-md.md", KNOWLEDGE_WORK_MD),
        // V8.5 内置工具技能：yt-dlp 音视频获取与解析
        ("yt_dlp_downloader.md", YT_DLP_DOWNLOADER_MD),
        // 视频翻译/配音/字幕（pyVideoTrans 外部工具）
        ("video_translate.md", VIDEO_TRANSLATE_MD),
        // 视频逆向拆解/复刻（rea-video 外部工具）
        ("video_reverse_engineer.md", VIDEO_REVERSE_ENGINEER_MD),
        // 代码驱动视频生产（OpenCut 外部工具）
        ("opencut_production.md", OPENCUT_PRODUCTION_MD),
        // 游戏开发路由（v2.0.0 技能包入口）：79 个技能正文在 skills/gamedev/<id>/SKILL.md
        ("gamedev_router.md", GAMEDEV_ROUTER_MD),
        // 工程流程路由（技能包入口）：11 个工程纪律技能正文在 skills/eng/<id>/SKILL.md
        ("eng_router.md", ENG_ROUTER_MD),
        // 短剧/漫剧三功能（散装内置功能技能）
        ("short_drama_script.md", SHORT_DRAMA_SCRIPT_MD),
        ("short_drama_storyboard.md", SHORT_DRAMA_STORYBOARD_MD),
        ("short_drama_img2video.md", SHORT_DRAMA_IMG2VIDEO_MD),
        // 短剧生产流程组织（吸收 Toonflow 闭环）
        ("short_drama_production.md", SHORT_DRAMA_PRODUCTION_MD),
        // 竞品拆解 / 从零自研
        ("competitor_analysis.md", COMPETITOR_ANALYSIS_MD),
        ("build_from_scratch.md", BUILD_FROM_SCRATCH_MD),
        // V9.2 文档工作技能：PPT / Word / Excel 制作（COM 直控 WPS）+ PDF 合并（pypdf）
        ("ppt_maker.md", PPT_MAKER_MD),
        ("word_maker.md", WORD_MAKER_MD),
        ("excel_toolbox.md", EXCEL_TOOLBOX_MD),
        ("pdf_merge.md", PDF_MERGE_MD),
        // V9.3 设计工作技能：CDR / Illustrator / Photoshop
        ("cdr_design.md", CDR_DESIGN_MD),
        ("ai_design.md", AI_DESIGN_MD),
        ("ps_design.md", PS_DESIGN_MD),
        // V9.4 最小改动纪律（ponytail 改写成平台可执行版）
        ("ponytail_lazy.md", PONYTAIL_LAZY_MD),
        // V9.2 思维协作技能包：10 个「让 AI 从实习生变合伙人」对话角色/思考框架技能
        ("thinking_partner.md", THINKING_PARTNER_MD),
        ("brutal_critic.md", BRUTAL_CRITIC_MD),
        ("reverse_engineer.md", REVERSE_ENGINEER_MD),
        ("expert_simulator.md", EXPERT_SIMULATOR_MD),
        ("decision_analyst.md", DECISION_ANALYST_MD),
        ("opportunity_finder.md", OPPORTUNITY_FINDER_MD),
        ("learning_accelerator.md", LEARNING_ACCELERATOR_MD),
        ("systems_builder.md", SYSTEMS_BUILDER_MD),
        ("knowledge_extractor.md", KNOWLEDGE_EXTRACTOR_MD),
        ("strategic_advisor.md", STRATEGIC_ADVISOR_MD),
    ] {
        let path = dir.join(file);
        let needs_write = if !path.exists() {
            true
        } else {
            match std::fs::read_to_string(&path) {
                Ok(existing) => existing_builtin_version(&existing) != Some(BUILTIN_SKILL_VERSION),
                Err(_) => false, // 读不动就不碰：宁可旧版可用，也不把技能搞丢
            }
        };
        if !needs_write {
            continue;
        }
        if path.exists() {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = std::fs::copy(&path, dir.join(format!("{file}.user-bak-{ts}.md")));
        }
        let _ = std::fs::write(&path, format!("{}{}", builtin_marker(), body));
    }

    // V9.4 外部引擎技能单独版本化：接入形态从「起服务 + 挂载」改为「技能包直用」，
    // 只比对这一个文件的正文，改动时静默覆盖，不牵动 BUILTIN_SKILL_VERSION 全量重写。
    let om_path = dir.join("openmotion_video.md");
    let om_body = format!("{}{}", builtin_marker(), OPENMOTION_VIDEO_MD);
    let om_stale = std::fs::read_to_string(&om_path)
        .map(|existing| existing != om_body)
        .unwrap_or(true);
    if om_stale {
        let _ = std::fs::write(&om_path, om_body);
    }

    // V9.6 PPT 方法论（吸收 ppt-master）：ppt_maker 走单独版本化。
    // 为什么不能只靠 BUILTIN_SKILL_VERSION：那个版本号是"整批内置技能"的标记，
    // 本次只改了 ppt_maker 一份正文，抬全局版本会把其它内置技能全部重写一遍
    // （冲掉用户对它们的微调）。所以照 seedance / ui_design_intelligence 的既有做法，
    // 只比对这一个文件的正文，内容变了就静默覆盖。
    let ppt_path = dir.join("ppt_maker.md");
    let ppt_body = format!("{}{}", builtin_marker(), PPT_MAKER_MD);
    let ppt_stale = std::fs::read_to_string(&ppt_path)
        .map(|existing| existing != ppt_body)
        .unwrap_or(true);
    if ppt_stale {
        if ppt_path.exists() {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = std::fs::copy(&ppt_path, dir.join(format!("ppt_maker.md.user-bak-{ts}.md")));
        }
        let _ = std::fs::write(&ppt_path, ppt_body);
    }

    // 儿童游戏技能（kid_game_ui）同样单独版本化：只比对本文件正文，改动时备份后覆盖。
    // 为什么不抬 BUILTIN_SKILL_VERSION：那个版本号是「整批内置技能」的标记，抬它会重写
    // 其余 50+ 份正文、冲掉用户对它们的微调（AGENTS.md 红线）；本次只改了儿童游戏一份。
    let kid_path = dir.join("kid_game_ui.md");
    let kid_body = format!("{}{}", builtin_marker(), KID_GAME_UI_MD);
    let kid_stale = std::fs::read_to_string(&kid_path)
        .map(|existing| existing != kid_body)
        .unwrap_or(true);
    if kid_stale {
        if kid_path.exists() {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ =
                std::fs::copy(&kid_path, dir.join(format!("kid_game_ui.md.user-bak-{ts}.md")));
        }
        let _ = std::fs::write(&kid_path, kid_body);
    }

    // Seedance 导演工艺同样单独版本化：只比对本文件正文，改动时静默覆盖，
    // 不牵动 BUILTIN_SKILL_VERSION 全量重写。
    let sd_path = dir.join("seedance_director.md");
    let sd_body = format!("{}{}", builtin_marker(), SEEDANCE_DIRECTOR_MD);
    let sd_stale = std::fs::read_to_string(&sd_path)
        .map(|existing| existing != sd_body)
        .unwrap_or(true);
    if sd_stale {
        let _ = std::fs::write(&sd_path, sd_body);
    }

    // UI 设计智能同样单独版本化：只比对本文件正文，改动时静默覆盖。
    let ui_path = dir.join("ui_design_intelligence.md");
    let ui_body = format!("{}{}", builtin_marker(), UI_DESIGN_INTELLIGENCE_MD);
    let ui_stale = std::fs::read_to_string(&ui_path)
        .map(|existing| existing != ui_body)
        .unwrap_or(true);
    if ui_stale {
        let _ = std::fs::write(&ui_path, ui_body);
    }

    // V9.5 设计令牌 / 前端艺术指导同样单独版本化：只比对本文件正文，改动时静默覆盖，
    // 不牵动 BUILTIN_SKILL_VERSION 全量重写（避免给存量用户刷出一堆 .user-bak）。
    for (file, body) in [
        ("design_token.md", DESIGN_TOKEN_MD),
        ("frontend_skill.md", FRONTEND_SKILL_MD),
        // V9.6 海报/视觉设计：同上，只比对本文件正文，避免全量重写冲掉用户微调
        ("poster_design.md", POSTER_DESIGN_MD),
    ] {
        let path = dir.join(file);
        let body = format!("{}{}", builtin_marker(), body);
        let stale = std::fs::read_to_string(&path)
            .map(|existing| existing != body)
            .unwrap_or(true);
        if stale {
            let _ = std::fs::write(&path, body);
        }
    }

    // PDF 公式保留翻译同样单独版本化：只比对本文件正文，改动时静默覆盖。
    let pdf_path = dir.join("pdf_math_translate.md");
    let pdf_body = format!("{}{}", builtin_marker(), PDF_MATH_TRANSLATE_MD);
    let pdf_stale = std::fs::read_to_string(&pdf_path)
        .map(|existing| existing != pdf_body)
        .unwrap_or(true);
    if pdf_stale {
        let _ = std::fs::write(&pdf_path, pdf_body);
    }

    // 已下线的内置技能（GGUF 模型体检已整块移除）：清掉旧版本写下的文件，
    // 避免用户技能列表里留下一个指向已不存在工具的空壳。只删带内置标记的，不动用户自建同名技能。
    let retired = dir.join("gguf_scanner.md");
    let retired_is_builtin = std::fs::read_to_string(&retired)
        .map(|existing| existing.starts_with(BUILTIN_MARKER_PREFIX))
        .unwrap_or(false);
    if retired_is_builtin {
        let _ = std::fs::remove_file(&retired);
    }
}

/// 解析本地技能包目录（skills/<id>/）。两种契约都支持：
/// - `manifest.json` + `prompt.md`：旧式 zip 包，字段最全（role / workflow / 成功标准）
/// - `SKILL.md`：agentskills 规范，frontmatter 的 displayName/version 直接进卡片
/// 两者都缺返回 None（不是技能目录，跳过）。
fn scan_local_skill_dir(dir: &std::path::Path) -> Option<SkillMeta> {
    let id = dir.file_name().and_then(|s| s.to_str())?.to_string();
    if !valid_skill_id(&id) {
        return None;
    }
    let manifest_path = dir.join("manifest.json");
    let prompt_path = dir.join("prompt.md");
    if manifest_path.is_file() && prompt_path.is_file() {
        let body = std::fs::read_to_string(&manifest_path).ok()?;
        let m: SkillManifest = serde_json::from_str(&body).ok()?;
        if !valid_skill_id(&m.id) {
            return None;
        }
        let prompt = std::fs::read_to_string(&prompt_path).unwrap_or_default();
        return Some(SkillMeta {
            name: m.id,
            title: if m.name.is_empty() {
                "未命名技能包".to_string()
            } else {
                m.name
            },
            bytes: prompt.len(),
            language: normalize_language(&m.language),
            description: m.description,
            version: m.version,
            packaged: true,
            role: m.role,
            workflow: m.workflow,
            success_metrics: m.success_metrics,
            invocation: if m.invocation.is_empty() { "both".to_string() } else { m.invocation },
        });
    }
    let skill_md = dir.join("SKILL.md");
    let body = std::fs::read_to_string(&skill_md).ok()?;
    if body.trim().is_empty() {
        return None;
    }
    let fm = parse_skill_frontmatter_meta(&body);
    let title = if !fm.display_name.is_empty() {
        fm.display_name
    } else if !fm.name.is_empty() {
        fm.name
    } else {
        id.clone()
    };
    Some(SkillMeta {
        name: id.clone(),
        title,
        bytes: body.len(),
        language: normalize_language(&id),
        description: fm.description,
        version: fm.version,
        packaged: true,
        role: String::new(),
        workflow: String::new(),
        success_metrics: String::new(),
        invocation: "both".to_string(),
    })
}

/// 散装 md 技能的「一句话描述」（进主脑常驻清单用，截到 200 字）：
/// 1) 有 YAML frontmatter（内置文件头可能先有 `<!-- wte-builtin -->` 标记行）→ 取 description；
/// 2) 否则取第一个非标题、非表格、非代码块的正文行。
///
/// 为什么要它：内置技能原来 description 恒为空，主脑清单里只显示「（全文见 read_skill）」，
/// 选择信号极弱。补上描述后主脑才可能判断「这个游戏任务该不该挂 gamedev_router」。
fn md_skill_description(body: &str) -> String {
    const MAX: usize = 200;
    let mut lines = body.lines().skip_while(|l| l.trim_start().starts_with("<!--"));
    let mut first = lines.next().unwrap_or("").trim();
    // frontmatter：`---` 开头，到下一条 `---` 结束；description 支持 `>` 折叠与缩进续行
    if first == "---" {
        let mut desc: Vec<String> = Vec::new();
        let mut in_desc = false;
        for l in lines.by_ref() {
            let t = l.trim_end();
            if t.trim() == "---" {
                break;
            }
            if in_desc {
                if t.starts_with(' ') || t.starts_with('\t') {
                    desc.push(t.trim().to_string());
                    continue;
                }
                in_desc = false;
            }
            if let Some(rest) = t.strip_prefix("description:") {
                let v = rest.trim().trim_start_matches('>').trim().to_string();
                if !v.is_empty() {
                    desc.push(v);
                }
                in_desc = true;
            }
        }
        let joined = desc.join(" ");
        if !joined.is_empty() {
            return clip_chars(&joined, MAX);
        }
        first = lines.next().unwrap_or("").trim();
    }
    for l in std::iter::once(first).chain(lines) {
        let t = l.trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with('|') || t.starts_with("```") {
            continue;
        }
        return clip_chars(t, MAX);
    }
    String::new()
}

/// 按字符（非字节）截断，避免中文 skill 描述在 200 字处被切出半个字。
fn clip_chars(text: &str, max: usize) -> String {
    let mut out = String::new();
    for (i, c) in text.chars().enumerate() {
        if i >= max {
            out.push('…');
            break;
        }
        out.push(c);
    }
    out
}

/// 列出技能目录下全部技能：散装 .md + 技能包目录（manifest+prompt 或 SKILL.md），按 id 排序。
#[tauri::command]
pub async fn get_skills() -> Result<Vec<SkillMeta>, crate::error::AppError> {
    ensure_default_skills();
    let dir = skills_dir();
    let mut out: Vec<SkillMeta> = Vec::new();
    let rd = std::fs::read_dir(&dir)
        .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    for ent in rd.flatten() {
        let path = ent.path();
        if path.is_dir() {
            // 技能包目录两种契约都认：
            // ① 旧契约 manifest.json + prompt.md（zip 安装）
            // ② 新契约 SKILL.md（agentskills 规范，允许带 references/ 多文件知识库）
            if let Some(meta) = scan_local_skill_dir(&path) {
                if !out.iter().any(|s| s.name == meta.name) {
                    out.push(meta);
                }
            }
            continue;
        }
        if path.extension().and_then(|s| s.to_str()) != Some("md") {
            continue;
        }
        let name = match path.file_stem().and_then(|s| s.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        // 内置技能升级时的用户备份文件（<id>.user-bak-<ts>.md）不是技能，不进列表
        if name.contains(".user-bak-") {
            continue;
        }
        let body = std::fs::read_to_string(&path).unwrap_or_default();
        let title = body
            .lines()
            .find(|l| l.trim_start().starts_with('#'))
            .map(|l| l.trim_start().trim_start_matches('#').trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| name.clone());
        let language = normalize_language(&name);
        out.push(SkillMeta {
            name,
            title,
            bytes: body.len(),
            language,
            description: md_skill_description(&body),
            version: String::new(),
            packaged: false,
            role: String::new(),
            workflow: String::new(),
            success_metrics: String::new(),
            invocation: "both".to_string(),
        });
    }
    // 合并外部只读技能（~/.agents/skills 等）：id 带 ext__ 前缀，与本地命名空间隔离；
    // 本地已存在同名时以本地为准（外部不覆盖平台内置/用户技能）。
    merge_external(&mut out, external_skills());
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// 把外部只读技能并进列表，并对「同一份包装了两处」去重：
/// 本地 `skills/dev-expert-pro/` 与外部 `~/.agents/skills/dev-expert-pro/` 同时存在时，
/// 只保留本地那条（`ext__dev-expert-pro` 跳过），否则下拉里会出现两个同名卡片。
fn merge_external(out: &mut Vec<SkillMeta>, ext: Vec<SkillMeta>) {
    for e in ext {
        let base = e.name.strip_prefix("ext__").unwrap_or(&e.name);
        if out.iter().any(|s| s.name == e.name || s.name == base) {
            continue;
        }
        out.push(e);
    }
}

/// 读取单个技能的全文：散装 md 读 <name>.md；技能包读 <name>/prompt.md；
/// ext__ 前缀读外部只读目录的 <dir>/SKILL.md（防路径穿越：目录名只允许字母数字 / _ / -）。
/// 防路径穿越：技能名只允许字母数字 / _ / -。
#[tauri::command]
pub async fn read_skill(name: String) -> Result<String, crate::error::AppError> {
    if !valid_skill_id(&name) {
        return Err(crate::error::AppError::new("SKILL_INVALID", "非法的技能名"));
    }
    // 外部只读技能：ext__<normalized-dir>，遍历外部根目录按归一化名匹配（只读，绝不写回）
    if let Some(raw) = name.strip_prefix(EXTERNAL_SKILL_PREFIX) {
        if !valid_skill_id(raw) {
            return Err(crate::error::AppError::new("SKILL_INVALID", "非法的外部技能名"));
        }
        for root in external_skills_dirs() {
            let Ok(rd) = std::fs::read_dir(&root) else { continue };
            for ent in rd.flatten() {
                let dir = ent.path();
                if !dir.is_dir() { continue; }
                let Some(dir_name) = dir.file_name().and_then(|s| s.to_str()) else { continue };
                let normalized: String = dir_name
                    .chars()
                    .map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
                    .collect();
                if normalized != raw { continue; }
                for file in ["SKILL.md", "prompt.md"] {
                    let p = dir.join(file);
                    if p.is_file() {
                        return std::fs::read_to_string(&p)
                            .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()));
                    }
                }
            }
        }
        return Err(crate::error::AppError::new("SKILL_NOT_FOUND", format!("外部技能 {name} 不存在")));
    }
    let dir = skills_dir();
    // 新契约技能包：skills/<id>/SKILL.md（多文件知识库的入口）
    let pkg_skill_md = dir.join(&name).join("SKILL.md");
    if pkg_skill_md.is_file() {
        return std::fs::read_to_string(&pkg_skill_md)
            .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()));
    }
    let pkg_prompt = dir.join(&name).join("prompt.md");
    if pkg_prompt.is_file() {
        return std::fs::read_to_string(&pkg_prompt)
            .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()));
    }
    let path = dir.join(format!("{name}.md"));
    // 游戏开发技能包：skills/gamedev/<id>/SKILL.md（顶层 gamedev 目录不是技能包，
    // 所以这 79 个技能不进 get_skills() 常驻清单，只在这里按 id 精确读取）
    let gd = dir.join("gamedev").join(&name).join("SKILL.md");
    if gd.is_file() {
        return std::fs::read_to_string(&gd)
            .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()));
    }
    // 工程流程技能包：skills/eng/<id>/SKILL.md（顶层 eng 目录不是技能包，
    // 所以这 11 个工程纪律技能不进 get_skills() 常驻清单，只在这里按 id 精确读取）
    let eng = dir.join("eng").join(&name).join("SKILL.md");
    if eng.is_file() {
        return std::fs::read_to_string(&eng)
            .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()));
    }
    // 短剧/漫剧技能包：skills/shortdrama/<id>/SKILL.md（顶层 shortdrama 目录不是技能包，
    // 这 12 个技能不进 get_skills() 常驻清单，只在这里按 id 精确读取）
    let body = std::fs::read_to_string(&path).map_err(|_| {
        crate::error::AppError::new("SKILL_NOT_FOUND", format!("技能 {name} 不存在"))
    })?;
    Ok(body)
}

// —— 多文件技能包：按需加载包内资料（dev-expert-pro 这类带 references/ 的知识库）——
// 边界：只读；只认包内相对路径；单文件 ≤1MB；只收文本类扩展名。
// 模型只拿到"可读清单 + 指定文件正文"，不需要知道真实安装路径。
const MAX_ASSET_BYTES: u64 = 1024 * 1024;
const MAX_ASSET_COUNT: usize = 300;
const MAX_ASSET_DEPTH: usize = 4;

/// 包内可读资料条目（相对路径 + 字节数）。
#[derive(Debug, serde::Serialize)]
pub struct SkillAsset {
    pub path: String,
    pub bytes: u64,
}

/// 技能根目录：ext__ 走外部只读目录，其余走本地 skills/<id>/。
fn resolve_skill_root(name: &str) -> Result<std::path::PathBuf, crate::error::AppError> {
    if !valid_skill_id(name) {
        return Err(crate::error::AppError::new("SKILL_INVALID", "非法的技能名"));
    }
    if let Some(raw) = name.strip_prefix(EXTERNAL_SKILL_PREFIX) {
        for root in external_skills_dirs() {
            let Ok(rd) = std::fs::read_dir(&root) else { continue };
            for ent in rd.flatten() {
                let dir = ent.path();
                if !dir.is_dir() {
                    continue;
                }
                let Some(dir_name) = dir.file_name().and_then(|s| s.to_str()) else { continue };
                let normalized: String = dir_name
                    .chars()
                    .map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
                    .collect();
                if normalized == raw {
                    return Ok(dir);
                }
            }
        }
        return Err(crate::error::AppError::new("SKILL_NOT_FOUND", format!("外部技能 {name} 不存在")));
    }
    let dir = skills_dir().join(name);
    if dir.is_dir() {
        return Ok(dir);
    }
    Err(crate::error::AppError::new("SKILL_NOT_FOUND", format!("技能 {name} 不是多文件包")))
}

/// 文本类扩展名白名单：二进制（图片 / zip / 可执行）不参与按需加载。
fn is_text_asset_ext(p: &std::path::Path) -> bool {
    let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "md" | "markdown" | "txt" | "json" | "yaml" | "yml" | "py" | "js" | "ts" | "rs"
            | "c" | "h" | "cpp" | "hpp" | "toml" | "csv"
    )
}

fn collect_assets(dir: &std::path::Path, rel_prefix: &str, out: &mut Vec<SkillAsset>, depth: usize) {
    if depth > MAX_ASSET_DEPTH || out.len() >= MAX_ASSET_COUNT {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for ent in rd.flatten() {
        let path = ent.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else { continue };
        if name.starts_with('.') {
            continue;
        }
        let rel = if rel_prefix.is_empty() {
            name.to_string()
        } else {
            format!("{rel_prefix}/{name}")
        };
        if path.is_dir() {
            collect_assets(&path, &rel, out, depth + 1);
            if out.len() >= MAX_ASSET_COUNT {
                return;
            }
            continue;
        }
        if !is_text_asset_ext(&path) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else { continue };
        if meta.len() > MAX_ASSET_BYTES {
            continue;
        }
        out.push(SkillAsset { path: rel, bytes: meta.len() });
        if out.len() >= MAX_ASSET_COUNT {
            return;
        }
    }
}

/// 列出技能包内资料（references/ scripts/ 等）：最多 300 条、深度 4、只文本类。
#[tauri::command]
pub async fn list_skill_assets(name: String) -> Result<Vec<SkillAsset>, crate::error::AppError> {
    let root = resolve_skill_root(&name)?;
    let mut out = Vec::new();
    collect_assets(&root, "", &mut out, 0);
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// 包内相对路径校验：拒绝对路径、`..`、控制字符与非白名单字符；
/// canonicalize 后必须仍在技能根内（软链也逃不出去）。
fn resolve_asset_path(
    root: &std::path::Path,
    rel: &str,
) -> Result<std::path::PathBuf, crate::error::AppError> {
    let rel = rel.trim().replace('\\', "/");
    let invalid = rel.is_empty()
        || rel.len() > 512
        || rel.starts_with('/')
        || rel.contains("..")
        || rel.chars().any(|c| c == '\0' || c.is_control())
        || !rel
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '/' | '_' | '-' | '.'));
    if invalid {
        return Err(crate::error::AppError::new(
            "SKILL_ASSET_INVALID",
            format!("非法的资料路径：{rel}"),
        ));
    }
    let root_canon = std::fs::canonicalize(root)
        .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    let target = root_canon.join(&rel);
    let target_canon = std::fs::canonicalize(&target).map_err(|_| {
        crate::error::AppError::new("SKILL_ASSET_NOT_FOUND", format!("资料不存在：{rel}"))
    })?;
    if !target_canon.starts_with(&root_canon) {
        return Err(crate::error::AppError::new("SKILL_ASSET_INVALID", "资料路径越出技能包"));
    }
    if !target_canon.is_file() {
        return Err(crate::error::AppError::new(
            "SKILL_ASSET_NOT_FOUND",
            format!("资料不是文件：{rel}"),
        ));
    }
    Ok(target_canon)
}

/// 按需读取技能包资料全文（挂载专题时由前端读取后注入，不进模型自造）。
#[tauri::command]
pub async fn read_skill_asset(name: String, rel: String) -> Result<String, crate::error::AppError> {
    let root = resolve_skill_root(&name)?;
    let path = resolve_asset_path(&root, &rel)?;
    if !is_text_asset_ext(&path) {
        return Err(crate::error::AppError::new("SKILL_ASSET_NOT_TEXT", "只支持文本类资料"));
    }
    let meta = std::fs::metadata(&path)
        .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    if meta.len() > MAX_ASSET_BYTES {
        return Err(crate::error::AppError::new(
            "SKILL_ASSET_TOO_BIG",
            "资料超过 1MB，已拒绝读取",
        ));
    }
    std::fs::read_to_string(&path)
        .map_err(|e| crate::error::AppError::new("SKILL_ASSET_NOT_TEXT", format!("读取失败：{e}")))
}

/// 弹出文件对话框选择技能包 zip（返回 None 表示用户取消）。
#[tauri::command]
pub async fn pick_skill_package(
    app: tauri::AppHandle,
) -> Result<Option<String>, crate::error::AppError> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .add_filter("技能包", &["zip"])
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok());
    Ok(picked.map(|p| p.to_string_lossy().to_string()))
}

/// 安装技能包：解压 zip 到 %APPDATA%/WebToExeLhm/skills/<id>/。
///
/// zip 结构：manifest.json（id/name/version/description/language）+ prompt.md，
/// 允许包外多一层目录前缀（如 myskill/manifest.json、Gitee 仓库的 repo-master/ 套层）。
/// manifest.json 缺失时以 prompt.md 定位技能根目录，并按目录名合成清单（剥 -master/-main 后缀）。
/// 安全：拒绝含 .. / 绝对路径 / 盘符的 zip entry，id 走白名单校验。
#[tauri::command]
pub async fn install_skill_package(zip_path: String) -> Result<SkillMeta, crate::error::AppError> {
    use crate::error::AppError;
    use std::io::Read;

    let file = std::fs::File::open(&zip_path).map_err(|e| {
        AppError::new("SKILL_PKG_IO", format!("无法打开技能包：{e}"))
    })?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| AppError::new("SKILL_PKG_INVALID", format!("不是有效的 zip 文件：{e}")))?;

    // 找标记文件的最短目录前缀（兼容 zip 根直出 / Gitee 仓库单层目录包裹两种打包方式）。
    // 优先 manifest.json；没有则以 prompt.md 为标记（Gitee 技能仓库允许只提交 prompt.md）。
    fn find_prefix(
        zip: &mut zip::ZipArchive<std::fs::File>,
        marker: &str,
    ) -> Result<Option<String>, AppError> {
        let mut prefix: Option<String> = None;
        for i in 0..zip.len() {
            let entry = zip
                .by_index(i)
                .map_err(|e| AppError::new("SKILL_PKG_INVALID", e.to_string()))?;
            let name = entry.name().replace('\\', "/");
            if name.ends_with(marker) {
                let p = name[..name.len() - marker.len()].to_string();
                if prefix.as_deref().map_or(true, |cur| p.len() < cur.len()) {
                    prefix = Some(p);
                }
            }
        }
        Ok(prefix)
    }
    let manifest_prefix = find_prefix(&mut zip, "manifest.json")?;
    let prefix = match manifest_prefix {
        Some(p) => p,
        None => find_prefix(&mut zip, "prompt.md")?.ok_or_else(|| {
            AppError::new("SKILL_PKG_INVALID", "技能包缺少 manifest.json 或 prompt.md")
        })?,
    };

    // 读取并校验 manifest；Gitee 仓库常没有 manifest.json，此时按目录名合成一份
    let manifest: SkillManifest = {
        match zip.by_name(&format!("{prefix}manifest.json")) {
            Ok(mut entry) => {
                let mut body = String::new();
                entry.read_to_string(&mut body).map_err(|e| {
                    AppError::new("SKILL_PKG_INVALID", format!("manifest.json 读取失败：{e}"))
                })?;
                serde_json::from_str(&body).map_err(|e| {
                    AppError::new("SKILL_PKG_INVALID", format!("manifest.json 解析失败：{e}"))
                })?
            }
            Err(_) => synthesize_manifest(&prefix),
        }
    };
    if !valid_skill_id(&manifest.id) {
        return Err(AppError::new(
            "SKILL_PKG_INVALID",
            "manifest.json 的 id 非法：只允许字母、数字、下划线、连字符（≤64 字符）",
        ));
    }
    if manifest.name.trim().is_empty() {
        return Err(AppError::new("SKILL_PKG_INVALID", "manifest.json 缺少 name 字段"));
    }

    // 目标目录：skills/<id>/，已存在先清空（同名覆盖 = 升级）
    let target = skills_dir().join(&manifest.id);
    if target.exists() {
        std::fs::remove_dir_all(&target)
            .map_err(|e| AppError::internal().with_detail(format!("清理旧版本失败：{e}")))?;
    }
    std::fs::create_dir_all(&target)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    let mut has_prompt = false;
    let mut prompt_bytes = 0usize;
    let result = (|| -> Result<(), AppError> {
        for i in 0..zip.len() {
            let mut entry = zip
                .by_index(i)
                .map_err(|e| AppError::new("SKILL_PKG_INVALID", e.to_string()))?;
            let name = entry.name().replace('\\', "/");
            if !name.starts_with(&prefix) {
                continue; // 只解压包内文件，忽略 zip 里其他位置的杂项
            }
            let rel = &name[prefix.len()..];
            if rel.is_empty() {
                continue;
            }
            // 防路径穿越：拒绝 ..、绝对路径、Windows 盘符
            let rel_path = std::path::Path::new(rel);
            let bad = rel_path.components().any(|c| {
                matches!(
                    c,
                    std::path::Component::ParentDir
                        | std::path::Component::RootDir
                        | std::path::Component::Prefix(_)
                )
            });
            if bad {
                return Err(AppError::new(
                    "SKILL_PKG_UNSAFE",
                    format!("技能包包含非法路径：{rel}"),
                ));
            }
            let out = target.join(rel_path);
            if name.ends_with('/') {
                std::fs::create_dir_all(&out)
                    .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
                continue;
            }
            // 安全红线：技能包只允许纯文本（.md / .json）。
            // 外部仓库的包一律不可执行，防止 .exe/.bat/.ps1/.dll 被投放成木马。
            let ext = rel_path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(ext.as_str(), "md" | "json") {
                return Err(AppError::new(
                    "SKILL_PKG_UNSAFE",
                    format!("技能包包含非文本文件：{rel}（只允许 .md / .json）"),
                ));
            }
            if let Some(parent) = out.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
            }
            let mut w = std::fs::File::create(&out)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
            std::io::copy(&mut entry, &mut w)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
            if rel == "prompt.md" {
                has_prompt = true;
                prompt_bytes = std::fs::metadata(&out).map(|m| m.len() as usize).unwrap_or(0);
            }
        }
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_dir_all(&target);
        return Err(e);
    }
    if !has_prompt {
        let _ = std::fs::remove_dir_all(&target);
        return Err(AppError::new("SKILL_PKG_INVALID", "技能包缺少 prompt.md"));
    }

    // Gitee 仓库只提交了 prompt.md（清单为合成）：把合成清单落盘成 manifest.json，
    // 否则 get_skills 列表因缺清单而跳过这个技能目录，安装了却看不见。
    let manifest_file = target.join("manifest.json");
    if !manifest_file.exists() {
        let body = serde_json::to_string_pretty(&manifest)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        if let Err(e) = std::fs::write(&manifest_file, body) {
            let _ = std::fs::remove_dir_all(&target);
            return Err(AppError::internal().with_detail(format!("manifest.json 写入失败：{e}")));
        }
    }

    Ok(SkillMeta {
        name: manifest.id,
        title: manifest.name,
        bytes: prompt_bytes,
        language: normalize_language(&manifest.language),
        description: manifest.description,
        version: manifest.version,
        packaged: true,
        role: manifest.role,
        workflow: manifest.workflow,
        success_metrics: manifest.success_metrics,
        invocation: if manifest.invocation.is_empty() { "both".to_string() } else { manifest.invocation },
    })
}

/// 卸载技能：删除技能包目录或散装 md；内置技能（cpp_console/cpp_gui/python）拒绝卸载。
#[tauri::command]
pub async fn uninstall_skill(name: String) -> Result<(), crate::error::AppError> {
    use crate::error::AppError;
    if !valid_skill_id(&name) {
        return Err(AppError::new("SKILL_INVALID", "非法的技能名"));
    }
    if BUILTIN_SKILLS.contains(&name.as_str()) {
        return Err(AppError::new("SKILL_BUILTIN", "内置技能不可卸载"));
    }
    let dir = skills_dir();
    let pkg = dir.join(&name);
    if pkg.is_dir() {
        std::fs::remove_dir_all(&pkg)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        return Ok(());
    }
    let md = dir.join(format!("{name}.md"));
    if md.is_file() {
        std::fs::remove_file(&md).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        return Ok(());
    }
    Err(AppError::new("SKILL_NOT_FOUND", format!("技能 {name} 不存在")))
}

/// 一键把提示词存成技能（扩展中心 · 提示词板块）。
///
/// 把提示词全文写成本地技能包 `skills/<id>/`（manifest.json + prompt.md），
/// 与 zip 安装的技能同契约：技能库可见、@技能 可匹配、主脑可 read_skill 注入。
/// id 以 `prompt-` 前缀隔离命名空间；同名已存在时覆盖更新（先删旧目录再 rename）。
/// 写入走 staging 原子范式：临时目录写完整 → rename 到位，绝不落半截包。
#[tauri::command]
pub async fn save_prompt_skill(
    id_hint: String,
    title: String,
    content: String,
    description: String,
) -> Result<SkillMeta, crate::error::AppError> {
    use crate::error::AppError;
    let title = title.trim().to_string();
    let content = content.trim().to_string();
    if title.is_empty() {
        return Err(AppError::new("SKILL_INVALID", "提示词标题不能为空"));
    }
    if content.is_empty() {
        return Err(AppError::new("SKILL_INVALID", "提示词内容为空，无法存为技能"));
    }
    if content.len() as u64 > MAX_SKILL_BYTES {
        return Err(AppError::new("SKILL_TOO_LARGE", "提示词超过 1MB 技能上限"));
    }
    // id：优先用外部 slug（英文稳定），非法字符折连字符；空 slug 用时间戳兜底
    let base: String = id_hint
        .trim()
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
        .collect();
    let base = base.trim_matches('-').to_string();
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut id = if base.is_empty() {
        format!("prompt-{ts}")
    } else if base.starts_with("prompt-") {
        base
    } else {
        format!("prompt-{base}")
    };
    if id.len() > 64 {
        let mut cut = 64;
        while !id.is_char_boundary(cut) {
            cut -= 1;
        }
        id.truncate(cut);
        id = id.trim_matches('-').to_string();
    }
    if !valid_skill_id(&id) {
        return Err(AppError::new("SKILL_INVALID", "生成的技能 id 非法"));
    }
    if BUILTIN_SKILLS.contains(&id.as_str()) {
        return Err(AppError::new("SKILL_BUILTIN", "内置技能不可覆盖"));
    }
    let dir = skills_dir();
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let staging = dir.join(format!(".staging-{id}-{ts}"));
    let write_result = (|| -> Result<(), AppError> {
        std::fs::create_dir_all(&staging)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        let manifest = SkillManifest {
            id: id.clone(),
            name: title.clone(),
            version: "1.0.0".to_string(),
            description: description.trim().to_string(),
            language: default_language(),
            role: String::new(),
            workflow: String::new(),
            success_metrics: String::new(),
            invocation: default_invocation(),
        };
        let body = serde_json::to_string_pretty(&manifest)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        std::fs::write(staging.join("manifest.json"), body)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        std::fs::write(staging.join("prompt.md"), format!("# {title}\n\n{content}\n"))
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        Ok(())
    })();
    if let Err(e) = write_result {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }
    let target = dir.join(&id);
    if target.exists() {
        if let Err(e) = std::fs::remove_dir_all(&target) {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(AppError::internal().with_detail(e.to_string()));
        }
    }
    if let Err(e) = std::fs::rename(&staging, &target) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(e.to_string()));
    }
    scan_local_skill_dir(&target)
        .ok_or_else(|| AppError::internal().with_detail("技能包写入后校验失败"))
}

// ---------- Gitee 技能发现与一键安装 ----------

/// Gitee 仓库条目（技能发现弹窗使用，字段与前端 camelCase 对齐）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GiteeSkillRepo {
    pub owner: String,
    pub repo: String,
    pub name: String,
    pub description: String,
    pub stars: u64,
    pub updated_at: String,
    pub html_url: String,
}

/// Gitee 搜索接口的最小反序列化结构（其余字段由 serde 自动忽略）。
#[derive(Debug, serde::Deserialize)]
struct GiteeRepoRaw {
    #[serde(default)]
    full_name: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    stargazers_count: u64,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    html_url: String,
}

/// 最小 percent-encoding：仅保留 RFC 3986 未保留字符，其余（含中文）统一转 %XX。
fn url_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 3);
    for &b in raw.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// owner/repo 白名单：仅 [A-Za-z0-9._-]，且拒绝空串 / 纯点（防路径注入）。
fn valid_gitee_segment(s: &str, max_len: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && !s.starts_with('.')
        && s != "."
        && s != ".."
}

// ---------------------------------------------------------------------------
// 技能搜索源设置（V8.4.46）：Gitee 匿名搜索接口已要求 access_token，
// 未配置时直接 403（GitHub / SkillsMP 不受影响）。
// 独立落盘 %APPDATA%/WebToExeLhm/search_sources.json，不碰主配置与保险箱。
// ---------------------------------------------------------------------------

/// 搜索源配置文件路径。
fn search_sources_path() -> Option<std::path::PathBuf> {
    crate::kernel::config::app_dir().map(|d| d.join("search_sources.json"))
}

/// 读取 Gitee 搜索 Token（空 = 未配置，搜索自动降级为 GitHub/SkillsMP 两源）。
pub fn gitee_search_token() -> String {
    let Some(p) = search_sources_path() else {
        return String::new();
    };
    let Ok(raw) = std::fs::read_to_string(p) else {
        return String::new();
    };
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| {
            v.get("giteeToken")
                .and_then(|t| t.as_str())
                .map(|s| s.trim().to_string())
        })
        .unwrap_or_default()
}

/// 设置页读取当前搜索源配置。
#[tauri::command]
pub fn get_search_sources() -> serde_json::Value {
    serde_json::json!({ "giteeToken": gitee_search_token() })
}

/// 设置页保存 Gitee Token（传空字符串 = 清除）。
#[tauri::command]
pub fn set_gitee_search_token(token: String) -> Result<(), crate::error::AppError> {
    use crate::error::AppError;
    let path = search_sources_path()
        .ok_or_else(|| AppError::new("SEARCH_SOURCE_FAILED", "无法定位应用数据目录"))?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| {
            AppError::new("SEARCH_SOURCE_FAILED", "创建搜索源配置目录失败")
                .with_detail(e.to_string())
        })?;
    }
    let body = serde_json::json!({ "giteeToken": token.trim() });
    let text = serde_json::to_string_pretty(&body).unwrap_or_else(|_| "{}".to_string());
    std::fs::write(&path, text).map_err(|e| {
        AppError::new("SEARCH_SOURCE_FAILED", "写入搜索源配置失败").with_detail(e.to_string())
    })?;
    Ok(())
}

/// 搜索 Gitee 技能仓库：query 为空时默认 "skill"，按 star 数降序取前 20 条。
/// 注意：Gitee 匿名搜索可能返回空列表（官方限制），前端需引导用户确认网络或稍后再试。
#[tauri::command]
pub async fn search_gitee_skills(
    query: String,
) -> Result<Vec<GiteeSkillRepo>, crate::error::AppError> {
    use crate::error::AppError;

    let q = {
        let t = query.trim();
        if t.is_empty() { "skill" } else { t }
    };
    // Gitee v5：sort 指定排序字段（stars_count），order 只接受 asc / desc
    let url = format!(
        "https://gitee.com/api/v5/search/repositories?q={}&sort=stars_count&order=desc&per_page=20",
        url_encode(q)
    );
    // 配置了设置页 Gitee Token 就带上（匿名接口已 403）；未配置保持原行为。
    let token = gitee_search_token();
    let url = if token.is_empty() {
        url
    } else {
        format!("{url}&access_token={}", url_encode(&token))
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .user_agent("WebToExeLhm/1.0 (Windows; skill discover)")
        .build()
        .map_err(|e| {
            AppError::new("GITEE_SEARCH_FAILED", "Gitee 客户端初始化失败")
                .with_detail(e.to_string())
        })?;
    let resp = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| {
            AppError::new("GITEE_SEARCH_FAILED", "Gitee 搜索请求失败，请检查网络")
                .with_detail(e.to_string())
        })?;
    if !resp.status().is_success() {
        return Err(AppError::new(
            "GITEE_SEARCH_FAILED",
            format!("Gitee 搜索失败：HTTP {}", resp.status()),
        ));
    }
    // reqwest 未开启 json feature：先取文本，再用 serde_json 解析
    let body = resp.text().await.map_err(|e| {
        AppError::new("GITEE_SEARCH_FAILED", "Gitee 搜索响应读取失败").with_detail(e.to_string())
    })?;
    let raws: Vec<GiteeRepoRaw> = serde_json::from_str(&body).map_err(|e| {
        AppError::new("GITEE_SEARCH_FAILED", "Gitee 搜索结果解析失败")
            .with_detail(e.to_string())
    })?;

    Ok(raws
        .into_iter()
        .filter_map(|r| {
            let full = r.full_name.trim().to_string();
            let mut parts = full.splitn(2, '/');
            let owner = parts.next().unwrap_or("").trim().to_string();
            let repo = parts
                .next()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| r.name.trim().to_string());
            if owner.is_empty() || repo.is_empty() {
                return None;
            }
            Some(GiteeSkillRepo {
                owner,
                repo,
                name: if r.name.trim().is_empty() { full } else { r.name },
                description: r.description,
                stars: r.stargazers_count,
                updated_at: r.updated_at,
                html_url: r.html_url,
            })
        })
        .collect())
}

// ---------- V8.0 技能仓库双源懒加载搜索（Gitee + GitHub 合并分页） ----------

/// 技能仓库候选（双源合并后的统一结构，字段前端 camelCase）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRepo {
    /// 来源："gitee" | "github"
    pub source: String,
    pub owner: String,
    pub repo: String,
    pub name: String,
    pub description: String,
    pub stars: u64,
    pub updated_at: String,
    pub html_url: String,
    /// GitHub 默认分支（GitHub 源用；Gitee 源为空串）
    pub default_branch: String,
}

/// 双源搜索分页结果（懒加载：前端滚动到底 → page+1 → has_more 为真继续）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRepoPage {
    pub items: Vec<SkillRepo>,
    pub page: u32,
    pub per_page: u32,
    pub has_more: bool,
    pub total: usize,
}

/// 搜索技能仓库：Gitee + GitHub 双源并行合并，按 star 降序，支持懒加载分页。
/// - query 为空时默认 "skill"（不再用品牌词硬搜，避免空结果误导）；
/// - page 从 1 开始；per_page 默认 20（上限 50）；
/// - has_more = 任一源本次返回满页（说明该源可能还有下一页）。
#[tauri::command]
pub async fn search_skill_repos(
    query: String,
    page: Option<u32>,
    per_page: Option<u32>,
) -> Result<SkillRepoPage, crate::error::AppError> {
    let q = {
        let t = query.trim();
        if t.is_empty() { "skill" } else { t }
    };
    let page = page.unwrap_or(1).max(1);
    let per_page = per_page.unwrap_or(20).clamp(1, 50);

    // 双源并行：各自请求当前页，单源失败不拖垮整体（错误按空页处理）
    let (gitee_res, github_res) =
        tokio::join!(fetch_gitee_page(q, page, per_page), fetch_github_page(q, page, per_page));

    let mut items: Vec<SkillRepo> = Vec::new();
    let mut has_more = false;
    if let Ok(g) = gitee_res {
        has_more |= g.len() as u32 >= per_page;
        items.extend(g);
    }
    if let Ok(gh) = github_res {
        has_more |= gh.len() as u32 >= per_page;
        items.extend(gh);
    }
    // 去重（owner/repo 不区分大小写），按 star 降序，同星按名字字典序
    let mut seen = std::collections::HashSet::new();
    items.retain(|r| {
        let key = format!("{}/{}", r.owner.to_lowercase(), r.repo.to_lowercase());
        seen.insert(key)
    });
    items.sort_by(|a, b| b.stars.cmp(&a.stars).then_with(|| a.name.cmp(&b.name)));
    let total = items.len();

    Ok(SkillRepoPage { items, page, per_page, has_more, total })
}

/// SkillsMP 社区市场搜索（天梯第三源）：GET https://skillsmp.com/api/v1/skills/search
/// - 匿名可用（50 次/日、10 次/分），按 star 降序；
/// - 映射为 SkillRepo（source = "skillsmp"；owner/repo 从 githubUrl 解析；html_url = SkillsMP 技能页）；
/// - 单源失败只影响本命令，不拖垮 Gitee/GitHub 双源。
#[tauri::command]
pub async fn search_skillsmp(
    query: Option<String>,
    page: Option<u32>,
    per_page: Option<u32>,
) -> Result<SkillRepoPage, crate::error::AppError> {
    use crate::error::AppError;

    let q = {
        let t = query.unwrap_or_default();
        let t = t.trim();
        if t.is_empty() { "agent".to_string() } else { t.to_string() }
    };
    let page = page.unwrap_or(1).max(1);
    let per_page = per_page.unwrap_or(20).clamp(1, 50);

    let url = format!(
        "https://skillsmp.com/api/v1/skills/search?q={}&page={}&limit={}&sortBy=stars",
        url_encode(&q),
        page,
        per_page
    );
    let client = reqwest::Client::builder()
        .no_proxy()
        .user_agent("WebToExeLhm/1.0 (Windows; skill hotlist)")
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| {
            AppError::new("SKILLSMP_CLIENT", "SkillsMP 客户端初始化失败").with_detail(e.to_string())
        })?;
    let resp = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| {
            AppError::new("SKILLSMP_SEARCH", "SkillsMP 搜索请求失败，请检查网络")
                .with_detail(e.to_string())
        })?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let msg = if status == 429 {
            "SkillsMP 匿名额度已用完（50 次/日），请稍后再试".to_string()
        } else {
            format!("SkillsMP 返回 HTTP {status}")
        };
        return Err(AppError::new("SKILLSMP_SEARCH", msg));
    }
    let v: serde_json::Value = resp.json().await.map_err(|e| {
        AppError::new("SKILLSMP_SEARCH", format!("解析 SkillsMP 响应失败：{e}"))
    })?;

    let mut out: Vec<SkillRepo> = Vec::new();
    if let Some(items) = v["data"]["skills"].as_array() {
        for item in items {
            let name = item["name"].as_str().unwrap_or("").trim().to_string();
            if name.is_empty() {
                continue;
            }
            let author = item["author"].as_str().unwrap_or("").trim().to_string();
            let gh = item["githubUrl"].as_str().unwrap_or("");
            let (owner, repo) =
                parse_github_tree_owner_repo(gh).unwrap_or_else(|| (author.clone(), name.clone()));
            if owner.is_empty() || repo.is_empty() {
                continue;
            }
            let skill_url = item["skillUrl"].as_str().unwrap_or("").to_string();
            out.push(SkillRepo {
                source: "skillsmp".to_string(),
                owner,
                repo,
                name,
                description: item["description"].as_str().unwrap_or("").to_string(),
                stars: item["stars"].as_u64().unwrap_or(0),
                updated_at: String::new(),
                html_url: if skill_url.is_empty() { gh.to_string() } else { skill_url },
                default_branch: String::new(),
            });
        }
    }
    let has_more = v["data"]["pagination"]["hasNext"].as_bool().unwrap_or(false);
    let total = {
        let t = v["data"]["pagination"]["total"].as_u64().unwrap_or(0) as usize;
        if t == 0 { out.len() } else { t }
    };

    Ok(SkillRepoPage { items: out, page, per_page, has_more, total })
}

/// 从 `https://github.com/{owner}/{repo}/tree/{branch}/...` 解析出 (owner, repo)。
fn parse_github_tree_owner_repo(url: &str) -> Option<(String, String)> {
    let rest = url
        .strip_prefix("https://github.com/")
        .or_else(|| url.strip_prefix("http://github.com/"))?;
    let mut segs = rest.split('/').filter(|s| !s.is_empty());
    let owner = segs.next()?.to_string();
    let repo = segs.next()?.to_string();
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some((owner, repo))
}

/// 拼接 GitHub MCP 搜索词：留空默认 `mcp server`；用户输入没带 mcp 时补上，
/// 避免搜出与 MCP 无关的高星仓库。
fn build_mcp_query(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        "mcp server".to_string()
    } else if t.to_lowercase().contains("mcp") {
        t.to_string()
    } else {
        format!("{t} mcp")
    }
}

/// 搜索 GitHub 高星 MCP 仓库（只读发现，不执行仓库代码）。
///
/// 与技能搜索的区别：
/// - 只查 GitHub，不混 Gitee（MCP 生态主要在 GitHub）；
/// - 固定按 star 降序，前端展示「高星推荐」；
/// - 过滤 `awesome-*` 清单（星高但不是可运行 server，避免霸榜）；
/// - **绝不自动执行仓库里的命令**：MCP 需要常驻进程，任意仓库自动接入会变成
///   任意代码执行；这里只做发现，接入仍走受控预设 / DSH 市场。
#[tauri::command]
pub async fn search_mcp_repos(
    query: Option<String>,
    page: Option<u32>,
    per_page: Option<u32>,
) -> Result<SkillRepoPage, crate::error::AppError> {
    let q = build_mcp_query(&query.unwrap_or_default());
    let page = page.unwrap_or(1).max(1);
    let per_page = per_page.unwrap_or(20).clamp(1, 50);

    let mut items = fetch_github_page(&q, page, per_page).await?;
    let raw_len = items.len();
    items.retain(|r| {
        let name = r.name.to_lowercase();
        let hay = format!("{} {}", r.name, r.description).to_lowercase();
        hay.contains("mcp") && !name.starts_with("awesome")
    });
    // 以「过滤前」的返回量判断是否还有下一页，避免过滤掉清单后误判到底
    let has_more = raw_len as u32 >= per_page;
    let total = items.len();
    Ok(SkillRepoPage { items, page, per_page, has_more, total })
}

/// Gitee 搜索一页 → SkillRepo（复用 search_gitee_skills 的请求语义，仅加 page 参数）。
async fn fetch_gitee_page(
    q: &str,
    page: u32,
    per_page: u32,
) -> Result<Vec<SkillRepo>, crate::error::AppError> {
    use crate::error::AppError;

    let url = format!(
        "https://gitee.com/api/v5/search/repositories?q={}&sort=stars_count&order=desc&per_page={}&page={}",
        url_encode(q),
        per_page,
        page
    );
    // 同 search_gitee_skills：有 Token 才带，匿名保持原样。
    let token = gitee_search_token();
    let url = if token.is_empty() {
        url
    } else {
        format!("{url}&access_token={}", url_encode(&token))
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .user_agent("WebToExeLhm/1.0 (Windows; skill discover)")
        .build()
        .map_err(|e| {
            AppError::new("GITEE_SEARCH_FAILED", "Gitee 客户端初始化失败")
                .with_detail(e.to_string())
        })?;
    let resp = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| {
            AppError::new("GITEE_SEARCH_FAILED", "Gitee 搜索请求失败，请检查网络")
                .with_detail(e.to_string())
        })?;
    if !resp.status().is_success() {
        return Err(AppError::new(
            "GITEE_SEARCH_FAILED",
            format!("Gitee 搜索失败：HTTP {}", resp.status()),
        ));
    }
    let body = resp.text().await.map_err(|e| {
        AppError::new("GITEE_SEARCH_FAILED", "Gitee 搜索响应读取失败").with_detail(e.to_string())
    })?;
    let raws: Vec<GiteeRepoRaw> = serde_json::from_str(&body).map_err(|e| {
        AppError::new("GITEE_SEARCH_FAILED", "Gitee 搜索结果解析失败")
            .with_detail(e.to_string())
    })?;

    Ok(raws
        .into_iter()
        .filter_map(|r| {
            let full = r.full_name.trim().to_string();
            let mut parts = full.splitn(2, '/');
            let owner = parts.next().unwrap_or("").trim().to_string();
            let repo = parts
                .next()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| r.name.trim().to_string());
            if owner.is_empty() || repo.is_empty() {
                return None;
            }
            let name = if r.name.trim().is_empty() { full } else { r.name };
            Some(SkillRepo {
                source: "gitee".to_string(),
                owner,
                repo,
                name,
                description: r.description,
                stars: r.stargazers_count,
                updated_at: r.updated_at,
                html_url: r.html_url,
                default_branch: String::new(),
            })
        })
        .collect())
}

/// GitHub 搜索一页 → SkillRepo（境外直连 no_proxy，对齐 pollinations 502 修复；
/// 与 plugins.rs github_search 同语义，仅加 page 参数并映射为 SkillRepo）。
async fn fetch_github_page(
    q: &str,
    page: u32,
    per_page: u32,
) -> Result<Vec<SkillRepo>, crate::error::AppError> {
    use crate::error::AppError;

    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| AppError::new("GH_CLIENT", format!("初始化 GitHub 客户端失败：{e}")))?;
    let resp = client
        .get("https://api.github.com/search/repositories")
        .header("User-Agent", "WebToExeLhm")
        .header("Accept", "application/vnd.github+json")
        .query(&[
            ("q", q),
            ("sort", "stars"),
            ("order", "desc"),
            ("per_page", &per_page.to_string()),
            ("page", &page.to_string()),
        ])
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| AppError::new("GH_SEARCH", format!("GitHub 搜索失败：{e}")))?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let msg = if status == 403 {
            "GitHub API 限流（未认证 60 次/小时），请稍后再试或配置 token".to_string()
        } else {
            format!("GitHub API 返回 HTTP {status}")
        };
        return Err(AppError::new("GH_SEARCH", msg));
    }
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| AppError::new("GH_SEARCH", format!("解析 GitHub 响应失败：{e}")))?;

    let mut out = Vec::new();
    if let Some(items) = v["items"].as_array() {
        for item in items {
            let full_name = item["full_name"].as_str().unwrap_or("").to_string();
            if full_name.is_empty() {
                continue;
            }
            let mut parts = full_name.splitn(2, '/');
            let owner = parts.next().unwrap_or("").to_string();
            let repo = parts.next().unwrap_or("").to_string();
            if owner.is_empty() || repo.is_empty() {
                continue;
            }
            out.push(SkillRepo {
                source: "github".to_string(),
                owner,
                repo,
                name: full_name,
                description: item["description"].as_str().unwrap_or("").to_string(),
                stars: item["stargazers_count"].as_u64().unwrap_or(0),
                updated_at: item["updated_at"].as_str().unwrap_or("").to_string(),
                html_url: item["html_url"].as_str().unwrap_or("").to_string(),
                default_branch: item["default_branch"].as_str().unwrap_or("HEAD").to_string(),
            });
        }
    }
    Ok(out)
}

/// Gitee 发行版（Release）里的单个附件
#[derive(Debug, Clone, serde::Deserialize)]
struct GiteeReleaseAsset {
    name: String,
    browser_download_url: String,
}

/// Gitee 发行版信息（只取安装技能用得到的字段）
#[derive(Debug, serde::Deserialize)]
struct GiteeRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    assets: Vec<GiteeReleaseAsset>,
}

/// 查询仓库最新发行版。Gitee 匿名可访问；无发行版或网络异常时返回 None（不报错，交给后续回退）。
async fn fetch_latest_release(
    client: &reqwest::Client,
    owner: &str,
    repo: &str,
) -> Option<GiteeRelease> {
    let url = format!("https://gitee.com/api/v5/repos/{owner}/{repo}/releases/latest");
    let resp = client.get(&url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    serde_json::from_str::<GiteeRelease>(&body).ok()
}

/// 在发行版附件里找文件名以 filename 结尾的附件（大小写不敏感）。
/// 只接受 gitee.com 的下载地址：附件 URL 来自服务端响应，必须锁死域名。
fn find_asset_url(release: &GiteeRelease, filename: &str) -> Option<String> {
    let want = filename.to_ascii_lowercase();
    release
        .assets
        .iter()
        .find(|a| {
            a.name.to_ascii_lowercase().ends_with(&want)
                && a.browser_download_url.starts_with("https://gitee.com/")
        })
        .map(|a| a.browser_download_url.clone())
}

/// 按「发行版附件 → 仓库 raw」顺序拉取 prompt.md 字节。
/// 安装与「更新巡检」共用同一条取源链路，保证巡检查到的版本就是升级会装上的版本。
async fn fetch_prompt_from_source(
    client: &reqwest::Client,
    owner: &str,
    repo: &str,
    release: Option<&GiteeRelease>,
    tried: &mut Vec<String>,
) -> Option<Vec<u8>> {
    if let Some(rel) = release {
        match find_asset_url(rel, "prompt.md") {
            Some(url) => match client.get(&url).send().await {
                Ok(r) if r.status().is_success() => match r.bytes().await {
                    Ok(b) if !b.is_empty() => return Some(b.to_vec()),
                    Ok(_) => tried.push(format!("Release {} 的 prompt.md 为空", rel.tag_name)),
                    Err(e) => tried.push(format!("Release 附件读取失败：{e}")),
                },
                Ok(r) => tried.push(format!("Release 附件 HTTP {}", r.status())),
                Err(e) => tried.push(format!("Release 附件下载失败：{e}")),
            },
            None => tried.push(format!("Release {} 没有 prompt.md 附件", rel.tag_name)),
        }
    } else {
        tried.push("仓库没有可用的发行版".to_string());
    }
    for branch in ["master", "main"] {
        let url = format!("https://gitee.com/{owner}/{repo}/raw/{branch}/prompt.md");
        match client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => match resp.bytes().await {
                Ok(bytes) if !bytes.is_empty() => return Some(bytes.to_vec()),
                Ok(_) => tried.push(format!("raw/{branch} 的 prompt.md 为空")),
                Err(e) => tried.push(format!("raw/{branch} 读取失败：{e}")),
            },
            Ok(resp) => tried.push(format!("raw/{branch} HTTP {}", resp.status())),
            Err(e) => tried.push(format!("raw/{branch} 请求失败：{e}")),
        }
    }
    None
}

/// 只读巡检：按安装时的同一取源链路取上游 prompt.md（不落盘、不改本地）。
/// 返回 (上游字节, 发行版 tag)；网络异常返回 (None, "")。
pub(crate) async fn peek_gitee_skill_upstream(
    owner: &str,
    repo: &str,
) -> (Option<Vec<u8>>, String) {
    if !valid_gitee_segment(owner, 64) || !valid_gitee_segment(repo, 100) {
        return (None, String::new());
    }
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .user_agent("WebToExeLhm/1.0 (Windows; skill update peek)")
        .build()
    {
        Ok(c) => c,
        Err(_) => return (None, String::new()),
    };
    let release = fetch_latest_release(&client, owner, repo).await;
    let tag = release
        .as_ref()
        .map(|r| r.tag_name.clone())
        .unwrap_or_default();
    let mut tried = Vec::new();
    let bytes =
        fetch_prompt_from_source(&client, owner, repo, release.as_ref(), &mut tried).await;
    (bytes, tag)
}

/// 从 Gitee 仓库一键安装技能。
///
/// 技能文件的两种发布方式，按优先级尝试（均为匿名可访问，实测通过）：
///   ① 发行版附件：`/api/v5/repos/{owner}/{repo}/releases/latest` → `releases/download/{tag}/prompt.md`
///      （技能作者用 Release 发布最省事，官方测试仓库 WebToExeLhm/min-gw 就是这种方式）
///   ② 仓库源码：`raw/{master|main}/prompt.md`（文件直接提交在仓库根目录时）
/// manifest.json 同样两级回退，两者都缺时按仓库名合成清单（剥 -master/-main 后缀）。
#[tauri::command]
pub async fn install_skill_from_gitee(
    owner: String,
    repo: String,
) -> Result<SkillMeta, crate::error::AppError> {
    use crate::error::AppError;

    let owner = owner.trim().to_string();
    let repo = repo.trim().to_string();
    if !valid_gitee_segment(&owner, 64) || !valid_gitee_segment(&repo, 100) {
        return Err(AppError::new(
            "SKILL_GITEE_INVALID",
            "owner / repo 只能包含字母、数字、点、下划线、连字符",
        ));
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .user_agent("WebToExeLhm/1.0 (Windows; skill install)")
        .build()
        .map_err(|e| {
            AppError::new("SKILL_GITEE_DOWNLOAD_FAILED", "Gitee 客户端初始化失败")
                .with_detail(e.to_string())
        })?;

    // —— 优先：最新发行版附件；回退：仓库 raw/{master|main}/prompt.md ——
    // 与 peek_gitee_skill_upstream 共用同一条取源链路（巡检与安装必须看同一处）。
    let release = fetch_latest_release(&client, &owner, &repo).await;
    let mut tried: Vec<String> = Vec::new();
    let prompt_bytes =
        fetch_prompt_from_source(&client, &owner, &repo, release.as_ref(), &mut tried).await;

    let prompt_bytes = prompt_bytes.ok_or_else(|| {
        AppError::new(
            "SKILL_GITEE_DOWNLOAD_FAILED",
            format!(
                "未能获取 prompt.md（{}）。请确认仓库公开，并把 prompt.md 上传为发行版附件，或提交到仓库根目录",
                tried.join("；")
            ),
        )
    })?;
    if prompt_bytes.len() as u64 > MAX_SKILL_BYTES {
        return Err(AppError::new(
            "SKILL_PKG_INVALID",
            format!("prompt.md 超过 1MB 上限（{} 字节）", prompt_bytes.len()),
        ));
    }

    // —— manifest.json 可选：Release 附件 → raw 源码 → 按仓库名合成 ——
    let mut manifest_text: Option<String> = None;
    if let Some(rel) = release.as_ref() {
        if let Some(url) = find_asset_url(rel, "manifest.json") {
            if let Ok(r) = client.get(&url).send().await {
                if r.status().is_success() {
                    manifest_text = r.text().await.ok().filter(|t| !t.trim().is_empty());
                }
            }
        }
    }
    if manifest_text.is_none() {
        for branch in ["master", "main"] {
            let url = format!("https://gitee.com/{owner}/{repo}/raw/{branch}/manifest.json");
            if let Ok(r) = client.get(&url).send().await {
                if r.status().is_success() {
                    let body = r.text().await.unwrap_or_default();
                    if !body.trim().is_empty() {
                        manifest_text = Some(body);
                        break;
                    }
                }
            }
        }
    }
    let manifest: SkillManifest = match manifest_text {
        Some(body) => serde_json::from_str(&body).map_err(|e| {
            AppError::new("SKILL_PKG_INVALID", format!("manifest.json 解析失败：{e}"))
        })?,
        None => synthesize_manifest(&format!("{repo}/")),
    };
    if !valid_skill_id(&manifest.id) {
        return Err(AppError::new(
            "SKILL_PKG_INVALID",
            "manifest.json 的 id 非法：只允许字母、数字、下划线、连字符（≤64 字符）",
        ));
    }
    if manifest.name.trim().is_empty() {
        return Err(AppError::new("SKILL_PKG_INVALID", "manifest.json 缺少 name 字段"));
    }

    // 落盘：skills/<id>/{prompt.md, manifest.json}（覆盖旧版本；失败清理不留半成品）
    let dir = skills_dir();
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let target = dir.join(&manifest.id);
    if target.exists() {
        std::fs::remove_dir_all(&target)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let write_result = (|| -> Result<(), AppError> {
        std::fs::create_dir_all(&target)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        std::fs::write(target.join("prompt.md"), &prompt_bytes)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        let manifest_body = serde_json::to_string_pretty(&manifest)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        std::fs::write(target.join("manifest.json"), manifest_body)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        // 来源回执：更新巡检据此知道「这个技能从哪个仓库装的」。
        // 手工 zip 安装没有来源，写不了也不影响安装。
        let installed_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let source = serde_json::json!({
            "source": "gitee",
            "owner": owner,
            "repo": repo,
            "installedAt": installed_at,
        });
        let _ = std::fs::write(
            target.join(".source.json"),
            serde_json::to_string(&source).unwrap_or_default(),
        );
        Ok(())
    })();
    if let Err(e) = write_result {
        let _ = std::fs::remove_dir_all(&target);
        return Err(e);
    }

    Ok(SkillMeta {
        name: manifest.id,
        title: manifest.name,
        bytes: prompt_bytes.len(),
        language: normalize_language(&manifest.language),
        description: manifest.description,
        version: manifest.version,
        packaged: true,
        role: manifest.role,
        workflow: manifest.workflow,
        success_metrics: manifest.success_metrics,
        invocation: if manifest.invocation.is_empty() { "both".to_string() } else { manifest.invocation },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_query_defaults_and_suffix() {
        assert_eq!(build_mcp_query(""), "mcp server");
        assert_eq!(build_mcp_query("   "), "mcp server");
        assert_eq!(build_mcp_query("postgres"), "postgres mcp");
        assert_eq!(build_mcp_query("playwright"), "playwright mcp");
        // 用户已经写了 mcp，不重复拼
        assert_eq!(build_mcp_query("MCP browser"), "MCP browser");
    }

    /// 批次 4 · 兼容性：旧技能包 manifest 不写 invocation 字段，反序列化后缺省 "both"（向后兼容）。
    #[test]
    fn manifest_invocation_defaults_to_both() {
        let m: SkillManifest = serde_json::from_str(
            r#"{"id":"legacy","name":"旧技能","version":"1.0.0","description":"d","language":"cpp"}"#,
        )
        .expect("旧 manifest 必须可解析");
        assert_eq!(m.invocation, "both");

        let m2: SkillManifest = serde_json::from_str(
            r#"{"id":"manual-skill","name":"手动","version":"1.0.0","description":"d","language":"cpp","invocation":"manual"}"#,
        )
        .expect("带 invocation 的 manifest 必须可解析");
        assert_eq!(m2.invocation, "manual");
    }

    /// P0-A 外部技能兼容：SKILL.md 的 YAML frontmatter 只取 name/description，
    /// 支持引号；无 frontmatter / 正文在前的普通 md 不误吞。
    #[test]
    fn external_skill_frontmatter_parsed() {
        let (n, d) = parse_skill_frontmatter(
            "---\nname: improve-codebase\ndescription: \"扫描架构并出报告\"\n---\n# 正文\n规则",
        );
        assert_eq!(n, "improve-codebase");
        assert_eq!(d, "扫描架构并出报告");

        let (n2, d2) = parse_skill_frontmatter("# 普通技能\n没有 frontmatter");
        assert!(n2.is_empty() && d2.is_empty());

        // frontmatter 必须先于正文：正文里出现 --- 不应被当头部
        let (n3, _) = parse_skill_frontmatter("# 标题\n正文\n---\nname: 假");
        assert!(n3.is_empty());
    }

    /// P0-A 只读边界：外部技能一律带 ext__ 前缀，与内置/本地命名空间隔离；
    /// 卸载白名单不含 ext__ 前缀（外部技能不可通过平台卸载——用户其它 agent 的技能不碰）。
    #[test]
    fn external_skill_namespace_is_isolated_and_readonly() {
        assert_eq!(EXTERNAL_SKILL_PREFIX, "ext__");
        assert!(format!("{EXTERNAL_SKILL_PREFIX}improve-codebase").starts_with("ext__"));
        assert!(valid_skill_id(&format!("{EXTERNAL_SKILL_PREFIX}improve-codebase")));
        // 内置技能名不带前缀，二者不会撞名
        assert!(BUILTIN_SKILLS.iter().all(|s| !s.starts_with(EXTERNAL_SKILL_PREFIX)));
        // 归一化：非法字符折成连字符后仍是合法 id（覆盖 agentskills 常见的下划线/点混排名）
        let normalized: String = "my.skill/v2".chars()
            .map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
            .collect();
        assert_eq!(normalized, "my-skill-v2");
        assert!(valid_skill_id(&format!("{EXTERNAL_SKILL_PREFIX}{normalized}")));
    }

    /// yt-dlp 内置技能：标准 SKILL.md frontmatter + 全链路命令齐备
    #[test]
    fn ytdlp_builtin_skill_covers_full_chain() {
        assert!(BUILTIN_SKILLS.contains(&"yt_dlp_downloader"));
        let s = YT_DLP_DOWNLOADER_MD;
        // 标准 agentskills frontmatter（能被 P0-A 外部扫描器同款解析）
        assert!(s.starts_with("---\nname: yt-dlp-downloader\ndescription:"));
        assert!(s.contains("---\n\n# 技能"));
        // 基础能力：下载/音频/字幕/画质/403
        assert!(s.contains("yt-dlp -x --audio-format mp3"));
        assert!(s.contains("--write-subs --write-auto-subs"));
        assert!(s.contains("--cookies-from-browser"));
        assert!(s.contains("bv*[height<=1080]+ba"));
        // MCP 10 工具等价解析链路：搜视频/元数据摘要/clean transcript/评论
        assert!(s.contains("ytsearch10:"));
        assert!(s.contains("--print \"标题:"));
        assert!(s.contains("clean transcript"));
        assert!(s.contains("--dump-comments"));
        // 安全边界：只下有权内容 + 默认不写源码目录
        assert!(s.contains("只下载用户有权保存的内容"));
        assert!(s.contains("不写项目源码目录"));
    }

    #[test]
    fn builtin_skills_have_key_rules() {
        assert!(CPP_CONSOLE_MD.contains("int main()"));
        assert!(CPP_CONSOLE_MD.contains("严禁秒退"));
        assert!(CPP_CONSOLE_UTF8_MD.contains("SetConsoleOutputCP(CP_UTF8)"));
        assert!(CPP_CONSOLE_UTF8_MD.contains("system(\"cls\")"));
        assert!(!CPP_CONSOLE_UTF8_MD.contains("wcout << L"));
        assert!(CPP_GUI_MD.contains("WinMain"));
        assert!(CPP_GUI_MD.contains("-mwindows"));
        assert!(CPP_GUI_MD.contains("WIN32_LEAN_AND_MEAN"));
        assert!(PYTHON_MD.contains("PyInstaller"));
        assert!(PYTHON_MD.contains("src/main.py"));
        assert!(MOBILE_WEB_MD.contains("viewport"));
        assert!(MOBILE_WEB_MD.contains("index.html"));
        assert!(BIGDATA_DASHBOARD_MD.contains("echarts"));
        assert!(BIGDATA_DASHBOARD_MD.contains("ECharts"));
        assert!(BIGDATA_DASHBOARD_MD.contains("#0B0F19"));
        assert!(BIGDATA_DASHBOARD_MD.contains("## 视觉铁律") || BIGDATA_DASHBOARD_MD.contains("UI 视觉铁律"));
        // 全局规则：所有内置技能都必须带这一节
        for md in [
            CPP_CONSOLE_MD,
            CPP_CONSOLE_UTF8_MD,
            CPP_GUI_MD,
            CPP_QT_MD,
            PYTHON_MD,
            MOBILE_WEB_MD,
            BIGDATA_DASHBOARD_MD,
            KID_GAME_UI_MD,
            CSS_ANIMATION_MD,
            GSAP_EXPLAINER_MD,
            SVG_ANATOMY_MD,
            HTML_MATERIAL_DESIGN_MD,
            LOGO_DESIGN_MD,
        ] {
            assert!(md.contains("## 全局规则（最高优先级）"));
        }
        // 外部模型/大文件降维铁律：C++ 三个技能必须带占位降级约束
        for md in [CPP_CONSOLE_MD, CPP_GUI_MD, CPP_QT_MD] {
            assert!(md.contains("## 外部模型/大文件降维铁律"));
            assert!(md.contains("std::filesystem::exists()"));
            assert!(md.contains("#if __has_include"));
        }
        assert_eq!(normalize_language("mobile_web"), "html");
        assert_eq!(normalize_language("bigdata_dashboard"), "html");
        // V9.4 最小改动纪律：注册进内置清单，且正文保留三条不可丢的硬闸与两行披露
        assert!(BUILTIN_SKILLS.contains(&"ponytail_lazy"));
        assert!(PONYTAIL_LAZY_MD.contains("## 一、动笔前先划范围"));
        assert!(PONYTAIL_LAZY_MD.contains("## 三、Never cut"));
        assert!(PONYTAIL_LAZY_MD.contains("shortcut:"));
        assert!(PONYTAIL_LAZY_MD.contains("## 五、每条交付回复的末尾两行"));
        assert!(PONYTAIL_LAZY_MD.contains("name: ponytail_lazy"));
        // V9.6 PPT 方法论（吸收 ppt-master）：先判场景 → 定叙事 → 逐页克制 → 可编辑交付 → 自检
        assert!(BUILTIN_SKILLS.contains(&"ppt_maker"));
        assert!(PPT_MAKER_MD.starts_with("---\nname: ppt_maker\n"));
        assert!(PPT_MAKER_MD.contains("第 0 步（不许跳过）：判场景"));
        assert!(PPT_MAKER_MD.contains("问题 → 原因 → 方案 → 行动"));
        assert!(PPT_MAKER_MD.contains("一页只回答一个核心问题"));
        assert!(PPT_MAKER_MD.contains("禁止整页图片化"));
        assert!(PPT_MAKER_MD.contains("交付前自检三条"));
        assert!(PPT_MAKER_MD.contains("## 反模式清单"));
        // COM 执行范式不能被"方法论"挤掉：没有它这份技能就无法落地
        assert!(PPT_MAKER_MD.contains("KWPP.Application"));
        assert!(PPT_MAKER_MD.contains("NotesPage"));
        // V9.4 Seedance 导演工艺：注册进内置清单，核心工艺闸门齐全，且不超单条注入上限
        assert!(BUILTIN_SKILLS.contains(&"seedance_director"));
        assert!(SEEDANCE_DIRECTOR_MD.starts_with("---\nname: seedance_director\n"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("## 全局规则（最高优先级）"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("镜头表先行"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("一镜一动作"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("逐镜锁定线"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("情绪+一个物理锚点"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("导演读解"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("负载阶梯"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("审核预筛"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("2.5 认整秒时间戳"));
        assert!(SEEDANCE_DIRECTOR_MD.contains("MIT"));
        assert!(SEEDANCE_DIRECTOR_MD.chars().count() <= 10_000);
        // V9.4 游戏生产流程纪律（CCGS 蒸馏）：并进路由器随游戏任务自动执行，且不超路由预算
        assert!(GAMEDEV_ROUTER_MD.contains("## 生产流程纪律"));
        assert!(GAMEDEV_ROUTER_MD.contains("尚未真人试玩"));
        assert!(GAMEDEV_ROUTER_MD.contains("一页 brief"));
        assert!(GAMEDEV_ROUTER_MD.contains("一次一个功能"));
        assert!(GAMEDEV_ROUTER_MD.contains("新做游戏先走流程"));
        assert!(GAMEDEV_ROUTER_MD.chars().count() <= 14_000);
        // V9.4 UI 设计智能：注册进内置清单，行业映射/字体纪律/UX 清单齐全，不超注入上限
        assert!(BUILTIN_SKILLS.contains(&"ui_design_intelligence"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.starts_with("---\nname: ui_design_intelligence\n"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.contains("## 全局规则（最高优先级）"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.contains("先锁设计系统"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.contains("#2563EB"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.contains("忌 AI 紫粉渐变"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.contains("系统字体栈优先"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.contains("4.5:1"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.contains("prefers-reduced-motion"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.contains("MIT"));
        assert!(UI_DESIGN_INTELLIGENCE_MD.chars().count() <= 10_000);
        // V9.5 设计令牌：注册进内置清单，三层令牌/CSS 变量/对比度与刻度齐全
        assert!(BUILTIN_SKILLS.contains(&"design_token"));
        assert!(DESIGN_TOKEN_MD.starts_with("---\nname: design_token\n"));
        assert!(DESIGN_TOKEN_MD.contains("## 二、三层令牌"));
        assert!(DESIGN_TOKEN_MD.contains("--color-primary"));
        assert!(DESIGN_TOKEN_MD.contains("4.5:1"));
        assert!(DESIGN_TOKEN_MD.contains("## 四、场景"));
        assert!(DESIGN_TOKEN_MD.chars().count() <= 10_000);
        // V9.5 前端艺术指导：注册进内置清单，构图/图像/文案/动效与验收齐全
        assert!(BUILTIN_SKILLS.contains(&"frontend_skill"));
        assert!(FRONTEND_SKILL_MD.starts_with("---\nname: frontend_skill\n"));
        assert!(FRONTEND_SKILL_MD.contains("## 二、构图优先"));
        assert!(FRONTEND_SKILL_MD.contains("## 五、图像"));
        assert!(FRONTEND_SKILL_MD.contains("## 十、验收"));
        assert!(FRONTEND_SKILL_MD.chars().count() <= 10_000);
        // V9.4 PDF 公式保留翻译：注册进内置清单，AGPL 边界/网关接法/双语产出齐全，不超注入上限
        assert!(BUILTIN_SKILLS.contains(&"pdf_math_translate"));
        assert!(PDF_MATH_TRANSLATE_MD.starts_with("---\nname: pdf_math_translate\n"));
        assert!(PDF_MATH_TRANSLATE_MD.contains("## 全局规则（最高优先级）"));
        assert!(PDF_MATH_TRANSLATE_MD.contains("AGPL"));
        assert!(PDF_MATH_TRANSLATE_MD.contains("只以子进程调用"));
        assert!(PDF_MATH_TRANSLATE_MD.contains("OPENAI_BASE_URL"));
        assert!(PDF_MATH_TRANSLATE_MD.contains("127.0.0.1:8787"));
        assert!(PDF_MATH_TRANSLATE_MD.contains("-mono.pdf"));
        assert!(PDF_MATH_TRANSLATE_MD.contains("-dual.pdf"));
        assert!(PDF_MATH_TRANSLATE_MD.contains("hf-mirror.com"));
        assert!(PDF_MATH_TRANSLATE_MD.chars().count() <= 10_000);
        // 视频翻译/配音（pyVideoTrans）：注册进内置清单，VTV 全流程命令/字幕类型/音色/边界齐全
        assert!(BUILTIN_SKILLS.contains(&"video_translate"));
        assert!(VIDEO_TRANSLATE_MD.starts_with("---\nname: video-translate\n"));
        assert!(VIDEO_TRANSLATE_MD.contains("--task vtv"));
        assert!(VIDEO_TRANSLATE_MD.contains("--subtitle_type"));
        assert!(VIDEO_TRANSLATE_MD.contains("en-US-GuyNeural"));
        assert!(VIDEO_TRANSLATE_MD.contains("Edge-TTS"));
        assert!(VIDEO_TRANSLATE_MD.contains("硬字幕"));
        assert!(VIDEO_TRANSLATE_MD.contains("uv sync"));
        assert!(VIDEO_TRANSLATE_MD.chars().count() <= 10_000);
        // 视频逆向拆解/复刻（rea-video）：注册进内置清单，decompose 命令/VIDEO.md/复刻干跑/判定/边界齐全
        assert!(BUILTIN_SKILLS.contains(&"video_reverse_engineer"));
        assert!(VIDEO_REVERSE_ENGINEER_MD.starts_with("---\nname: video-reverse-engineer\n"));
        assert!(VIDEO_REVERSE_ENGINEER_MD.contains("rea-video decompose"));
        assert!(VIDEO_REVERSE_ENGINEER_MD.contains("VIDEO.md"));
        assert!(VIDEO_REVERSE_ENGINEER_MD.contains("--dry-run"));
        assert!(VIDEO_REVERSE_ENGINEER_MD.contains("实拍"));
        assert!(VIDEO_REVERSE_ENGINEER_MD.contains("不编造"));
        assert!(VIDEO_REVERSE_ENGINEER_MD.contains("DRM"));
        assert!(VIDEO_REVERSE_ENGINEER_MD.chars().count() <= 10_000);
        // 短剧生产流程组织（吸收 Toonflow 闭环）：注册进内置清单，六步闭环/资产卡/逐集验收/分工齐全
        assert!(BUILTIN_SKILLS.contains(&"short_drama_production"));
        assert!(SHORT_DRAMA_PRODUCTION_MD.starts_with("---\nname: short_drama_production\n"));
        assert!(SHORT_DRAMA_PRODUCTION_MD.contains("生产闭环"));
        assert!(SHORT_DRAMA_PRODUCTION_MD.contains("角色卡"));
        assert!(SHORT_DRAMA_PRODUCTION_MD.contains("逐集闭环"));
        assert!(SHORT_DRAMA_PRODUCTION_MD.contains("video_translate"));
        assert!(SHORT_DRAMA_PRODUCTION_MD.contains("video-reverse-engineer"));
        assert!(SHORT_DRAMA_PRODUCTION_MD.chars().count() <= 10_000);
        // 代码驱动视频生产（OpenCut）：注册进内置清单，CLI 命令/字级字幕/Remotion/互补边界齐全
        assert!(BUILTIN_SKILLS.contains(&"opencut_production"));
        assert!(OPENCUT_PRODUCTION_MD.starts_with("---\nname: opencut_production\n"));
        assert!(OPENCUT_PRODUCTION_MD.contains("opencut-render"));
        assert!(OPENCUT_PRODUCTION_MD.contains("opencut-transcribe"));
        assert!(OPENCUT_PRODUCTION_MD.contains("字级字幕"));
        assert!(OPENCUT_PRODUCTION_MD.contains("Remotion"));
        assert!(OPENCUT_PRODUCTION_MD.contains("hyperframes"));
        assert!(OPENCUT_PRODUCTION_MD.chars().count() <= 10_000);
        assert_eq!(normalize_language("kid_game_ui"), "html");
        assert_eq!(normalize_language("python"), "python");
        assert_eq!(normalize_language("cpp_gui"), "cpp");
        // V8.1 纯代码技能：css/svg/gsap 一律走 html（web_exe 套壳出 exe），严禁落 cpp
        assert_eq!(normalize_language("css_animation"), "html");
        assert_eq!(normalize_language("gsap_explainer"), "html");
        assert_eq!(normalize_language("svg_anatomy"), "html");
        // Logo 设计：交付「预览页 + 内嵌 SVG」，同样走 html，严禁落 cpp
        assert_eq!(normalize_language("logo_design"), "html");
        // 三个新技能必须带各自的关键约束
        assert!(CSS_ANIMATION_MD.contains("@keyframes"));
        assert!(HTML_MATERIAL_DESIGN_MD.contains("backdrop-filter: blur(16px) saturate(180%)"));
        assert!(HTML_MATERIAL_DESIGN_MD.contains("10px 10px 0 #000"));
        // Logo 设计技能：必须登记进内置清单、落到技能库、带四套变体与 SVG 硬规范
        assert!(BUILTIN_SKILLS.contains(&"logo_design"));
        assert!(LOGO_DESIGN_MD.starts_with("---\nname: logo_design\n"));
        assert!(LOGO_DESIGN_MD.contains("全彩 / 单色（黑） / 反白"));
        assert!(LOGO_DESIGN_MD.contains("viewBox=\"0 0 512 512\""));
        assert!(LOGO_DESIGN_MD.contains("不用 filter 模糊与投影"));
        assert!(LOGO_DESIGN_MD.contains("禁止描摹现成标志"));
        assert!(LOGO_DESIGN_MD.contains("2–3 个思路明显不同的方向"));
        // V9.6 海报/视觉设计技能：必须登记进内置清单、带 A4 印刷级硬规范与留白规则
        assert!(BUILTIN_SKILLS.contains(&"poster_design"));
        assert!(POSTER_DESIGN_MD.starts_with("---\nname: poster_design\n"));
        assert!(POSTER_DESIGN_MD.contains("size:A4;margin:0"));
        assert!(POSTER_DESIGN_MD.contains("overflow:hidden"));
        assert!(POSTER_DESIGN_MD.contains("留白占位"));
        assert!(POSTER_DESIGN_MD.contains("禁止编造"));
        assert!(POSTER_DESIGN_MD.contains("禁止外链字体"));
        // V9.2 思维协作技能包：10 个技能必须登记进内置清单、带 frontmatter name、
        // 角色设定 / 规则约束 / 精简通用版+高阶顶配版 / 适配说明 五段结构。
        for (id, md) in [
            ("thinking_partner", THINKING_PARTNER_MD),
            ("brutal_critic", BRUTAL_CRITIC_MD),
            ("reverse_engineer", REVERSE_ENGINEER_MD),
            ("expert_simulator", EXPERT_SIMULATOR_MD),
            ("decision_analyst", DECISION_ANALYST_MD),
            ("opportunity_finder", OPPORTUNITY_FINDER_MD),
            ("learning_accelerator", LEARNING_ACCELERATOR_MD),
            ("systems_builder", SYSTEMS_BUILDER_MD),
            ("knowledge_extractor", KNOWLEDGE_EXTRACTOR_MD),
            ("strategic_advisor", STRATEGIC_ADVISOR_MD),
        ] {
            assert!(BUILTIN_SKILLS.contains(&id), "未登记进内置清单: {id}");
            assert!(md.starts_with(&format!("---\nname: {id}\n")), "frontmatter 缺失: {id}");
            assert!(md.contains("## 一、角色设定"), "缺角色设定: {id}");
            assert!(md.contains("## 二、规则约束"), "缺规则约束: {id}");
            assert!(md.contains("精简通用版"), "缺精简通用版: {id}");
            assert!(md.contains("高阶顶配版"), "缺高阶顶配版: {id}");
            assert!(md.contains("## 五、适配说明"), "缺适配说明: {id}");
        }
        assert!(HTML_MATERIAL_DESIGN_MD.contains("一个界面只用一种主材质") || HTML_MATERIAL_DESIGN_MD.contains("只选一种主材质"));
        assert!(HTML_MATERIAL_DESIGN_MD.contains("conic-gradient"));
        assert!(CSS_ANIMATION_MD.contains("零网络") || CSS_ANIMATION_MD.contains("零 CDN"));
        assert!(GSAP_EXPLAINER_MD.contains("gsap.timeline()"));
        assert!(GSAP_EXPLAINER_MD.contains("cdn.jsdelivr.net"));
        assert!(SVG_ANATOMY_MD.contains("viewBox"));
        assert!(SVG_ANATOMY_MD.contains("儿童模式专属"));
    }

    #[test]
    fn default_skills_written_once() {
        isolate("iso-once");
        ensure_default_skills();
        let dir = skills_dir();
        assert!(dir.join("cpp_console.md").exists());
        assert!(dir.join("cpp_console_utf8.md").exists());
        assert!(dir.join("cpp_gui.md").exists());
        assert!(dir.join("python.md").exists());
        assert!(dir.join("bigdata_dashboard.md").exists());
        assert!(dir.join("kid_game_ui.md").exists());
        // V8.1 三个纯代码技能必须随包写入
        assert!(dir.join("css_animation.md").exists());
        assert!(dir.join("gsap_explainer.md").exists());
        assert!(dir.join("svg_anatomy.md").exists());
        // Seedance 导演工艺：独立版本化写入，正文与常量逐字一致（带内置标记）
        let sd = std::fs::read_to_string(dir.join("seedance_director.md")).unwrap();
        assert_eq!(sd, format!("{}{}", builtin_marker(), SEEDANCE_DIRECTOR_MD));
        // UI 设计智能：独立版本化写入，正文与常量逐字一致
        let ui = std::fs::read_to_string(dir.join("ui_design_intelligence.md")).unwrap();
        assert_eq!(ui, format!("{}{}", builtin_marker(), UI_DESIGN_INTELLIGENCE_MD));
        // V9.5 设计令牌 / 前端艺术指导：独立版本化写入，正文与常量逐字一致
        for (file, body) in [
            ("design_token.md", DESIGN_TOKEN_MD),
            ("frontend_skill.md", FRONTEND_SKILL_MD),
        ] {
            let text = std::fs::read_to_string(dir.join(file)).unwrap();
            assert_eq!(text, format!("{}{}", builtin_marker(), body));
        }
        // PDF 公式保留翻译：独立版本化写入，正文与常量逐字一致
        let pdf = std::fs::read_to_string(dir.join("pdf_math_translate.md")).unwrap();
        assert_eq!(pdf, format!("{}{}", builtin_marker(), PDF_MATH_TRANSLATE_MD));
        // 升级后的内置技能必须带当前版本标记 + 视觉质量层（儿童模式 UI 漂亮的根基）
        let gui = std::fs::read_to_string(dir.join("cpp_gui.md")).unwrap();
        assert!(
            existing_builtin_version(&gui) == Some(BUILTIN_SKILL_VERSION),
            "cpp_gui.md 缺少当前内置版本标记"
        );
        assert!(gui.contains("视觉质量铁律"), "cpp_gui.md 缺少视觉质量层");
    }

    /// M2 三模式特色化：无标记的旧版内置文件必须被升级，且旧内容备份保留。
    #[test]
    fn builtin_upgrade_backs_up_unmarked_legacy() {
        let dir = std::env::temp_dir().join(format!("wte-skills-up-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        // 模拟旧版安装：无标记的 cpp_gui.md（内容是用户自定义改过的）
        std::fs::write(dir.join("cpp_gui.md"), "# 技能：旧版自定义 GUI\n我的自定义规则").unwrap();

        // 直接复用 ensure 的判定逻辑（不整体调用——ensure 用的是真实 app data 目录）
        let existing = std::fs::read_to_string(dir.join("cpp_gui.md")).unwrap();
        assert_eq!(existing_builtin_version(&existing), None);
        let needs_write = existing_builtin_version(&existing) != Some(BUILTIN_SKILL_VERSION);
        assert!(needs_write, "无标记旧文件必须触发升级");
        if needs_write {
            std::fs::copy(&dir.join("cpp_gui.md"), dir.join("cpp_gui.md.user-bak-1.md")).unwrap();
            std::fs::write(
                dir.join("cpp_gui.md"),
                format!("{}{}", builtin_marker(), "# 技能：新内置"),
            )
            .unwrap();
        }
        // 升级后：新文件带标记，备份里是用户的自定义内容
        assert_eq!(
            existing_builtin_version(&std::fs::read_to_string(dir.join("cpp_gui.md")).unwrap()),
            Some(BUILTIN_SKILL_VERSION)
        );
        assert!(std::fs::read_to_string(dir.join("cpp_gui.md.user-bak-1.md"))
            .unwrap()
            .contains("我的自定义规则"));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 当前版本标记的文件不重复覆盖（保留用户对内置技能的微调）。
    #[test]
    fn builtin_marker_version_parse() {
        assert_eq!(existing_builtin_version(&format!("{}正文", builtin_marker())), Some(BUILTIN_SKILL_VERSION));
        assert_eq!(existing_builtin_version("<!-- wte-builtin:v1 -->\n旧版"), Some(1));
        assert_eq!(existing_builtin_version("# 用户自定义技能\n无标记"), None);
        assert_eq!(existing_builtin_version(""), None);
    }

    /// 造一个内存技能包 zip：manifest.json + prompt.md + 额外 entries
    fn build_test_zip(dir: &std::path::Path, name: &str, extra: &[&str]) -> std::path::PathBuf {
        use std::io::Write;
        let path = dir.join(format!("{name}.zip"));
        let file = std::fs::File::create(&path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        let manifest = format!(
            r#"{{"id":"{name}","name":"测试技能 {name}","version":"1.0.0","description":"测试","language":"cpp"}}"#
        );
        zw.start_file("manifest.json", opts).unwrap();
        zw.write_all(manifest.as_bytes()).unwrap();
        zw.start_file("prompt.md", opts).unwrap();
        zw.write_all(b"# test prompt").unwrap();
        for e in extra {
            zw.start_file(*e, opts).unwrap();
            zw.write_all(b"evil").unwrap();
        }
        zw.finish().unwrap();
        path
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("webtoexe_skill_test_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 体检#10：写盘用例开头把 skills_dir 钉到本用例隔离目录（线程级 override）。
    fn isolate(tag: &str) -> std::path::PathBuf {
        let d = temp_dir(tag);
        set_test_skills_dir(d.clone());
        d
    }

    /// metadata 块里的 displayName / version 必须被认出来（扩展中心卡片用它们）
    #[test]
    fn frontmatter_reads_display_name_and_version() {
        let body = "---\nname: dev-expert-pro\ndescription: \"编程专家 Pro：融合工程专题\"\nmetadata:\n  slug: \"dev-expert-pro\"\n  displayName: \"编程专家 Pro\"\n  version: \"1.1.0\"\n---\n\n# 编程专家 Pro\n";
        let fm = parse_skill_frontmatter_meta(body);
        assert_eq!(fm.name, "dev-expert-pro");
        assert_eq!(fm.display_name, "编程专家 Pro");
        assert_eq!(fm.version, "1.1.0");
        assert!(fm.description.starts_with("编程专家 Pro"));
    }

    /// 没有 metadata 块的普通 SKILL.md：行为与旧解析器一致，顶层 version 也认
    #[test]
    fn frontmatter_without_metadata_keeps_old_behavior() {
        let body = "---\nname: tdd\ndescription: 测试驱动开发。\n---\n# TDD\n";
        let fm = parse_skill_frontmatter_meta(body);
        assert_eq!(fm.name, "tdd");
        assert_eq!(fm.description, "测试驱动开发。");
        assert!(fm.display_name.is_empty());
        let body2 = "---\nname: x\nversion: \"2.0\"\n---\n";
        assert_eq!(parse_skill_frontmatter_meta(body2).version, "2.0");
    }

    /// YAML 块标量：`description: >`（折叠，多行合一）与 `|`（字面，保换行）必须还原真实文本。
    /// gamedev 子技能大量用 `>`，只认单行会把描述解析成 `>`，丢光真实描述（技能大脑评分靠它）。
    #[test]
    fn frontmatter_reads_block_scalar_description() {
        let folded = "---\nname: godot-2d-movement\ndescription: >\n  Godot 4.7 CharacterBody2D movement in GDScript: platformer run and jump,\n  top-down 8-direction motion, slopes and one-way platforms.\nlicense: MIT\n---\n正文\n";
        let fm = parse_skill_frontmatter_meta(folded);
        assert_eq!(fm.name, "godot-2d-movement");
        assert!(fm.description.contains("Godot 4.7 CharacterBody2D"));
        assert!(fm.description.contains("platformer run and jump"));
        assert!(!fm.description.contains("license"), "块标量必须止于顶格键，不得吞掉 license");
        // 折叠：多行合并成一行（空格分隔），不带原始换行
        assert!(!fm.description.contains('\n'));

        let literal = "---\nname: foo\ndescription: |\n  line one\n  line two\n---\n";
        let fm2 = parse_skill_frontmatter_meta(literal);
        assert_eq!(fm2.description, "line one\nline two");

        let strip = "---\nname: bar\ndescription: >-\n  folded\n  with strip\n---\n";
        let fm3 = parse_skill_frontmatter_meta(strip);
        assert_eq!(fm3.description, "folded with strip");
    }

    /// 目录技能包只放 SKILL.md（无 manifest/prompt）：必须被列表识别，子资料可列可读
    #[test]
    fn local_skill_dir_with_skill_md_is_listed() {
        let root = temp_dir("skillmd");
        let dir = root.join("dev-expert-pro");
        std::fs::create_dir_all(dir.join("references")).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: dev-expert-pro\ndescription: 专家包\nmetadata:\n  displayName: \"编程专家 Pro\"\n  version: \"1.1.0\"\n---\n# x\n",
        )
        .unwrap();
        std::fs::write(dir.join("references").join("harmonyos.md"), "# 鸿蒙\n").unwrap();

        let meta = scan_local_skill_dir(&dir).expect("SKILL.md 包应被识别");
        assert_eq!(meta.name, "dev-expert-pro");
        assert_eq!(meta.title, "编程专家 Pro");
        assert_eq!(meta.version, "1.1.0");
        assert!(meta.packaged);

        let mut out = Vec::new();
        collect_assets(&dir, "", &mut out, 0);
        assert!(out.iter().any(|a| a.path == "references/harmonyos.md"));
        let p = resolve_asset_path(&dir, "references/harmonyos.md").unwrap();
        assert!(p.ends_with("harmonyos.md"));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 资料路径红线：`..` / 绝对路径 / 反斜杠穿越一律拒绝，包内正常路径放行
    #[test]
    fn asset_path_rejects_traversal_and_absolute() {
        let root = temp_dir("assets");
        std::fs::create_dir_all(root.join("references")).unwrap();
        std::fs::write(root.join("references").join("a.md"), "ok").unwrap();
        std::fs::write(root.join("secret.md"), "no").unwrap();
        for bad in [
            "../secret.md",
            "references/../../secret.md",
            "/etc/passwd",
            "C:\\Windows\\win.ini",
            "references\\..\\..\\secret.md",
        ] {
            assert!(resolve_asset_path(&root, bad).is_err(), "应拒绝：{bad}");
        }
        assert!(resolve_asset_path(&root, "references/a.md").is_ok());
        assert!(resolve_asset_path(&root, "nope.md").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn install_skill_package_ok() {
        isolate("iso-ok");
        ensure_default_skills();
        let tmp = temp_dir("ok");
        let zip_path = build_test_zip(&tmp, "test_pkg_ok", &[]);
        let meta = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(meta.name, "test_pkg_ok");
        assert_eq!(meta.title, "测试技能 test_pkg_ok");
        assert!(meta.packaged);
        // 解压到位且能被列表 / 读取命令发现
        let prompt = read_skill("test_pkg_ok".to_string()).await.unwrap();
        assert!(prompt.contains("test prompt"));
        let list = get_skills().await.unwrap();
        assert!(list.iter().any(|s| s.name == "test_pkg_ok" && s.packaged));
        // 清理
        uninstall_skill("test_pkg_ok".to_string()).await.unwrap();
        assert!(!skills_dir().join("test_pkg_ok").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn install_skill_package_rejects_path_traversal() {
        isolate("iso-evil");
        ensure_default_skills();
        let tmp = temp_dir("evil");
        // zip 内夹带 ../ 穿越条目：必须整体拒绝且不留残余目录
        let zip_path = build_test_zip(&tmp, "test_pkg_evil", &["../evil.md", "sub/../../evil2.md"]);
        let err = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap_err();
        assert_eq!(err.code, "SKILL_PKG_UNSAFE");
        assert!(!skills_dir().join("test_pkg_evil").exists());
        assert!(!skills_dir().join("evil.md").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 仿 Gitee 仓库 zip：所有文件套一层 my-skill-master/，须自动下钻找到技能根目录
    #[tokio::test]
    async fn install_skill_package_gitee_nested_prefix() {
        isolate("iso-gitee-nested");
        ensure_default_skills();
        use std::io::Write;
        let tmp = temp_dir("gitee_nested");
        let zip_path = tmp.join("my-skill-master.zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("my-skill-master/manifest.json", opts).unwrap();
            zw.write_all(
                r#"{"id":"my-skill","name":"我的技能","version":"1.0.0","description":"t","language":"cpp"}"#
                    .as_bytes(),
            )
            .unwrap();
            zw.start_file("my-skill-master/prompt.md", opts).unwrap();
            zw.write_all(b"# nested prompt").unwrap();
            zw.finish().unwrap();
        }
        let meta = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(meta.name, "my-skill");
        assert!(meta.packaged);
        let prompt = read_skill("my-skill".to_string()).await.unwrap();
        assert!(prompt.contains("nested prompt"));
        uninstall_skill("my-skill".to_string()).await.unwrap();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// Gitee 仓库只提交 prompt.md（无 manifest.json）：按目录名合成清单并补写落盘
    #[tokio::test]
    async fn install_skill_package_prompt_only_synthesizes_manifest() {
        isolate("iso-prompt-only");
        ensure_default_skills();
        use std::io::Write;
        let tmp = temp_dir("prompt_only");
        let zip_path = tmp.join("cool-game-master.zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("cool-game-master/prompt.md", opts).unwrap();
            zw.write_all(b"# cool game rules").unwrap();
            zw.finish().unwrap();
        }
        let meta = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap();
        // -master 分支后缀被剥掉，且合成清单已补写，列表命令能发现这个技能
        assert_eq!(meta.name, "cool-game");
        let prompt = read_skill("cool-game".to_string()).await.unwrap();
        assert!(prompt.contains("cool game rules"));
        let list = get_skills().await.unwrap();
        assert!(list.iter().any(|s| s.name == "cool-game" && s.packaged));
        uninstall_skill("cool-game".to_string()).await.unwrap();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 合成清单的 id 归一化：剥分支后缀、非法字符转连字符、空名兜底
    #[test]
    fn synthesize_manifest_normalizes_id() {
        assert_eq!(synthesize_manifest("cool-game-master/").id, "cool-game");
        assert_eq!(synthesize_manifest("repo-main/").id, "repo");
        assert_eq!(synthesize_manifest("a b-master/").id, "a-b");
        assert_eq!(synthesize_manifest("").id, "gitee-skill");
    }

    /// 角色智能体字段兼容：旧技能包（无 role 字段）解析为空串；新技能包字段完整透传到 SkillMeta
    #[tokio::test]
    async fn role_fields_backward_compatible() {
        isolate("iso-role");
        ensure_default_skills();
        use std::io::Write;
        let tmp = temp_dir("role");

        // 旧包：manifest 不含 role / workflow / success_metrics
        let old_zip = tmp.join("old-skill.zip");
        {
            let file = std::fs::File::create(&old_zip).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("manifest.json", opts).unwrap();
            zw.write_all(
                r#"{"id":"old-skill","name":"旧技能","version":"1","description":"","language":"cpp"}"#
                    .as_bytes(),
            )
            .unwrap();
            zw.start_file("prompt.md", opts).unwrap();
            zw.write_all(b"# old").unwrap();
            zw.finish().unwrap();
        }
        let meta = install_skill_package(old_zip.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(meta.role, "");
        assert_eq!(meta.workflow, "");
        assert_eq!(meta.success_metrics, "");

        // 新包：带完整角色字段
        let new_zip = tmp.join("role-skill.zip");
        {
            let file = std::fs::File::create(&new_zip).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("manifest.json", opts).unwrap();
            zw.write_all(
                r#"{"id":"role-skill","name":"角色技能","language":"cpp","role":"资深 C++ 工程师","workflow":"1.分析需求 -> 2.设计结构 -> 3.输出代码 -> 4.自查防秒退","success_metrics":"代码必须一次性编译通过"}"#
                    .as_bytes(),
            )
            .unwrap();
            zw.start_file("prompt.md", opts).unwrap();
            zw.write_all(b"# role rules").unwrap();
            zw.finish().unwrap();
        }
        let meta = install_skill_package(new_zip.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(meta.role, "资深 C++ 工程师");
        assert!(meta.workflow.contains("防秒退"));
        assert_eq!(meta.success_metrics, "代码必须一次性编译通过");
        // 列表命令也能读出角色字段
        let list = get_skills().await.unwrap();
        let found = list.iter().find(|s| s.name == "role-skill").unwrap();
        assert_eq!(found.role, "资深 C++ 工程师");
        assert_eq!(found.success_metrics, "代码必须一次性编译通过");

        uninstall_skill("old-skill".to_string()).await.unwrap();
        uninstall_skill("role-skill".to_string()).await.unwrap();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 联网实测（默认忽略）：cargo test --lib live_gitee -- --ignored --nocapture
    /// 对真实仓库 WebToExeLhm/min-gw 跑一键安装：该仓库把 prompt.md / manifest.json
    /// 作为 4.6.1 发行版附件发布，应走「Release 附件」分支安装成功。
    #[tokio::test]
    #[ignore = "requires-net: 需要联网访问 Gitee"]
    async fn live_gitee_install_mingw_repo() {
        let meta = install_skill_from_gitee("WebToExeLhm".to_string(), "min-gw".to_string())
            .await
            .expect("从 WebToExeLhm/min-gw 安装技能失败");
        println!(
            "✅ 安装成功：{} -> skills/{}（v{}）",
            meta.title, meta.name, meta.version
        );
        assert_eq!(meta.name, "gitee_test_hitmouse");
        let dir = skills_dir().join("gitee_test_hitmouse");
        assert!(dir.join("prompt.md").exists(), "prompt.md 未落盘");
        assert!(dir.join("manifest.json").exists(), "manifest.json 未落盘");
        uninstall_skill(meta.name).await.unwrap();
    }

    /// 联网实测（默认忽略）：搜索 API 连通性（匿名被限流返回空列表也算链路正常）
    #[tokio::test]
    #[ignore = "requires-net: 需要联网访问 Gitee"]
    async fn live_gitee_search() {
        let r = search_gitee_skills("WebToExeLhm-Skill".to_string()).await;
        assert!(r.is_ok(), "搜索请求失败：{:?}", r.err());
        println!("搜索返回 {} 条结果", r.unwrap().len());
    }

    #[tokio::test]
    async fn install_skill_package_rejects_missing_prompt() {
        isolate("iso-noprompt");
        ensure_default_skills();
        use std::io::Write;
        let tmp = temp_dir("noprompt");
        let zip_path = tmp.join("noprompt.zip");
        let file = std::fs::File::create(&zip_path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zw.start_file("manifest.json", opts).unwrap();
        zw.write_all(br#"{"id":"test_pkg_noprompt","name":"x","version":"1","description":"","language":"cpp"}"#)
            .unwrap();
        zw.finish().unwrap();
        let err = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap_err();
        assert_eq!(err.code, "SKILL_PKG_INVALID");
        assert!(!skills_dir().join("test_pkg_noprompt").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn uninstall_builtin_rejected() {
        let err = uninstall_skill("cpp_console".to_string()).await.unwrap_err();
        assert_eq!(err.code, "SKILL_BUILTIN");
        let err = uninstall_skill("../etc".to_string()).await.unwrap_err();
        assert_eq!(err.code, "SKILL_INVALID");
    }

    fn fake_meta(name: &str, title: &str) -> SkillMeta {
        SkillMeta {
            name: name.to_string(),
            title: title.to_string(),
            bytes: 1,
            language: "cpp".to_string(),
            description: String::new(),
            version: String::new(),
            packaged: true,
            role: String::new(),
            workflow: String::new(),
            success_metrics: String::new(),
            invocation: "both".to_string(),
        }
    }

    /// 同一份包装在本地与外部两处时，卡片只出一条（本地优先），下拉里不重复。
    #[test]
    fn merge_external_dedupes_same_package() {
        let mut out = vec![fake_meta("dev-expert-pro", "编程专家 Pro")];
        merge_external(
            &mut out,
            vec![
                fake_meta("ext__dev-expert-pro", "编程专家 Pro"),
                fake_meta("ext__tdd", "tdd"),
                fake_meta("dev-expert-pro", "编程专家 Pro"),
            ],
        );
        let names: Vec<&str> = out.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["dev-expert-pro", "ext__tdd"]);
    }

    /// 真包实测（默认忽略）：用装机目录里真实存在的 dev-expert-pro 多文件技能包，
    /// 走 `get_skills` → `list_skill_assets` → `read_skill_asset` 全链路，打印卡片元信息、
    /// 资料清单与 references/harmonyos.md 正文，作为「主脑能读懂多文件结构」的可核验证据。
    #[tokio::test]
    #[ignore = "requires-local-ui: 需要本机已安装 dev-expert-pro 技能包"]
    async fn live_dev_expert_pro_package() {
        let all = get_skills().await.unwrap();
        let card = all
            .iter()
            .find(|s| s.name == "dev-expert-pro")
            .expect("get_skills 未列出 dev-expert-pro");
        println!("[卡片] title={} version={} bytes={} packaged={}", card.title, card.version, card.bytes, card.packaged);

        let assets = list_skill_assets("dev-expert-pro".to_string()).await.unwrap();
        let md: Vec<_> = assets.iter().filter(|a| a.path.ends_with(".md")).collect();
        println!("[资料] 共 {} 个文件，md {} 个", assets.len(), md.len());
        for p in ["references/harmonyos.md", "references/code-generation.md", "references/execution-safety.md"] {
            let hit = md.iter().find(|a| a.path == p);
            println!("[资料] {} -> {}", p, hit.map(|a| format!("{} B", a.bytes)).unwrap_or_else(|| "缺失".into()));
        }

        let body = read_skill_asset("dev-expert-pro".to_string(), "references/harmonyos.md".to_string())
            .await
            .unwrap();
        println!("[正文] references/harmonyos.md 前 220 字：\n{}", &body.chars().take(220).collect::<String>());
        assert!(body.contains("ArkUI") || body.contains("ArkTS") || body.contains("鸿蒙"));
    }

    /// 真机验收（uizze-ui）：安装到 %APPDATA%\WebToExeLhm\skills 后，
    /// 卡片要显示 metadata.displayName/version，references/ 子资料要能读出来。
    #[tokio::test]
    #[ignore = "requires-local-ui: 需要本机已安装 uizze-ui 技能包"]
    async fn live_uizze_ui_package() {
        let all = get_skills().await.unwrap();
        let card = all
            .iter()
            .find(|s| s.name == "uizze-ui" || s.name == "ext__uizze-ui")
            .expect("get_skills 未列出 uizze-ui（检查 skills 目录或 SKILL.md frontmatter）");
        println!(
            "[卡片] name={} title={} version={} bytes={} packaged={}",
            card.name, card.title, card.version, card.bytes, card.packaged
        );
        assert_eq!(card.title, "Uizze UI 设计");
        assert_eq!(card.version, "1.0.0");

        let assets = list_skill_assets(card.name.clone()).await.unwrap();
        println!("[资料] 共 {} 个文件：{:?}", assets.len(), assets.iter().map(|a| a.path.clone()).collect::<Vec<_>>());
        let hit = assets.iter().find(|a| a.path == "references/workflow.md").expect("缺 references/workflow.md");
        println!("[资料] references/workflow.md -> {} B", hit.bytes);

        let body = read_skill_asset(card.name.clone(), "references/workflow.md".to_string())
            .await
            .unwrap();
        println!("[正文] references/workflow.md 前 200 字：\n{}", &body.chars().take(200).collect::<String>());
        assert!(body.contains("image first") || body.contains("Image-first") || body.contains("UI image"));
    }

    /// 提示词一键存技能：写入 → 列表可见 → 全文可读 → 覆盖更新 → 卸载干净。
    #[tokio::test]
    async fn save_prompt_skill_roundtrip() {
        isolate("iso-prompt-roundtrip");
        ensure_default_skills();
        let meta = save_prompt_skill(
            "code-review-test".into(),
            "代码审查测试提示词".into(),
            "你是一名严格的代码审查员，逐条列出缺陷。".into(),
            "来自 prompts.chat 的测试条目".into(),
        )
        .await
        .unwrap();
        assert_eq!(meta.name, "prompt-code-review-test");
        assert!(meta.packaged);
        assert_eq!(meta.title, "代码审查测试提示词");
        let list = get_skills().await.unwrap();
        assert!(list.iter().any(|s| s.name == "prompt-code-review-test"));
        let body = read_skill("prompt-code-review-test".to_string()).await.unwrap();
        assert!(body.contains("严格的代码审查员"));
        // 覆盖更新：同 id 再存一次，内容换新且不报错
        let meta2 = save_prompt_skill(
            "code-review-test".into(),
            "代码审查测试提示词 v2".into(),
            "第二版全文内容。".into(),
            String::new(),
        )
        .await
        .unwrap();
        assert_eq!(meta2.name, "prompt-code-review-test");
        let body2 = read_skill("prompt-code-review-test".to_string()).await.unwrap();
        assert!(body2.contains("第二版全文内容"));
        uninstall_skill("prompt-code-review-test".to_string()).await.unwrap();
        assert!(!skills_dir().join("prompt-code-review-test").exists());
    }

    /// 提示词存技能的红线：空内容 / 空标题拒绝，非法字符折连字符，内置名不可覆盖。
    #[tokio::test]
    async fn save_prompt_skill_rejects_bad_input() {
        let err = save_prompt_skill("x".into(), "标题".into(), "  ".into(), String::new())
            .await
            .unwrap_err();
        assert_eq!(err.code, "SKILL_INVALID");
        let err = save_prompt_skill("x".into(), "  ".into(), "内容".into(), String::new())
            .await
            .unwrap_err();
        assert_eq!(err.code, "SKILL_INVALID");
        // 非法字符（空格 / 斜杠）折成连字符，不产生路径穿越
        let meta = save_prompt_skill(
            "a b/../c".into(),
            "折叠测试".into(),
            "内容".into(),
            String::new(),
        )
        .await
        .unwrap();
        assert!(valid_skill_id(&meta.name));
        assert!(!meta.name.contains('/') && !meta.name.contains(".."));
        uninstall_skill(meta.name.clone()).await.unwrap();
    }

    /// 用户关联技能根目录：关联 → 外部扫描可见（ext__ 前缀）→ 取消关联 → 不再可见。
    #[tokio::test]
    async fn skill_roots_add_scan_remove() {
        let root = temp_dir("roots");
        let pkg = root.join("root-test-expert");
        std::fs::create_dir_all(&pkg).unwrap();
        std::fs::write(
            pkg.join("SKILL.md"),
            "---\nname: root-test-expert\ndescription: 关联目录测试专家\n---\n# 关联目录测试专家\n正文",
        )
        .unwrap();
        let root_str = root.to_string_lossy().to_string();
        let listed = add_skill_root(root_str.clone()).await.unwrap();
        assert!(listed.iter().any(|p| p == &root_str));
        // 重复关联去重
        let listed2 = add_skill_root(root_str.clone()).await.unwrap();
        assert_eq!(listed.len(), listed2.len());
        // 外部扫描能拿到 ext__ 前缀技能
        let ext = external_skills();
        assert!(ext.iter().any(|s| s.name == "ext__root-test-expert"));
        // 非法路径拒绝
        let err = add_skill_root(root.join("not-exist").to_string_lossy().to_string())
            .await
            .unwrap_err();
        assert_eq!(err.code, "SKILL_ROOT_INVALID");
        // 取消关联后不再可见
        let listed3 = remove_skill_root(root_str.clone()).await.unwrap();
        assert!(!listed3.iter().any(|p| p == &root_str));
        let ext2 = external_skills();
        assert!(!ext2.iter().any(|s| s.name == "ext__root-test-expert"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
