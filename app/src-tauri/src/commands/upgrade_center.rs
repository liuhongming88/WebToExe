//! 能力升级中心：只针对「用户真实装过、而且与常用任务相关」的技能/插件做上游巡检。
//!
//! 设计约束（刘总定稿）：
//!   1. **不随机搜索**：只在已安装范围里检查更新，候选来源是安装时落盘的来源回执；
//!   2. **按常用任务过滤**：前端传当前任务画像的 top 域（game/data/network/…），
//!      后端只巡检域名匹配的已装项；不传 / 传空数组 = 用户手动全量检查；
//!   3. **只读巡检**：check 阶段只下载/比较，绝不写盘；确认升级才动文件；
//!   4. **失败静默**：离线、限流、仓库删了都只是少一条候选，绝不弹错打断用户；
//!   5. **升级可回滚**：技能先备份目录再重装，失败自动还原；插件由
//!      `github_skill_to_plugin_in_ex` 内部做原子替换 + 回滚。
//!
//! 来源回执：
//!   - 技能：`skills/<id>/.source.json`（install_skill_from_gitee 写入）
//!   - 插件：`.contract.json` 的 `repo`（github-scavenge）或 `plugin.json` 的 `ghRepo`

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const GITHUB_API: &str = "https://api.github.com";

/// 单条升级候选（前端升级卡直接渲染）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeCandidate {
    /// "skill" | "plugin"
    pub kind: String,
    pub id: String,
    pub name: String,
    pub current_version: String,
    /// 上游版本（release tag / commit 短 sha；拿不到时为空，表示「内容有更新」）
    pub latest_version: String,
    /// "gitee" | "github"
    pub source: String,
    /// owner/repo
    pub repo: String,
    pub reason: String,
    pub installed_at: u64,
    /// 推断出的任务域（game/tool/data/network/vision/audio/空）
    pub domain: String,
}

/// 升级结果（前端据此提示「已升级到 …」）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeOutcome {
    pub kind: String,
    pub id: String,
    pub name: String,
    pub version: String,
}

// ---------------------------------------------------------------------------
// 纯函数（可单测）
// ---------------------------------------------------------------------------

/// 解析 GitHub 仓库 URL / owner/repo 文本 → (owner, repo)。
fn parse_repo(raw: &str) -> Option<(String, String)> {
    let t = raw.trim().trim_end_matches('/');
    let t = t.strip_suffix(".git").unwrap_or(t);
    let parts: Vec<&str> = if t.contains("://") {
        // https://github.com/owner/repo → 取 path 的后两段
        t.split("://")
            .nth(1)?
            .split('/')
            .filter(|s| !s.is_empty())
            .skip(1)
            .collect()
    } else {
        t.split('/').filter(|s| !s.is_empty()).collect()
    };
    if parts.len() < 2 {
        return None;
    }
    let owner = parts[0].trim().to_string();
    let repo = parts[1].trim().to_string();
    if !valid_segment(&owner, 64) || !valid_segment(&repo, 100) {
        return None;
    }
    Some((owner, repo))
}

/// owner / repo 片段白名单：字母数字 + `.` `_` `-`，禁止路径穿越。
fn valid_segment(s: &str, max_len: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && !s.starts_with('.')
        && s != "."
        && s != ".."
}

/// 从「技能/插件名称 + 描述」推断任务域。与前端 `domainFromText` 同优先级：
/// vision > network > audio > game > data > tool，首个命中即定域；识别不出返回空串。
fn infer_domain(text: &str) -> &'static str {
    let t = text.to_lowercase();
    let has = |ws: &[&str]| ws.iter().any(|w| t.contains(w));
    if has(&[
        "人脸",
        "图像",
        "识别",
        "摄像头",
        "视觉",
        "opencv",
        "车牌",
        "ocr",
        "文字识别",
    ]) {
        "vision"
    } else if has(&[
        "爬虫",
        "抓取",
        "网络",
        "请求",
        "下载",
        "http",
        "api",
        "接口",
        "网页抓取",
    ]) {
        "network"
    } else if has(&[
        "音乐",
        "音频",
        "声音",
        "语音",
        "播放器",
        "录音",
        "音效",
        "midi",
    ]) {
        "audio"
    } else if has(&[
        "游戏",
        "打地鼠",
        "贪吃蛇",
        "五子棋",
        "扫雷",
        "井字棋",
        "俄罗斯方块",
        "飞机大战",
        "2048",
    ]) {
        "game"
    } else if has(&[
        "数据",
        "大屏",
        "看板",
        "dashboard",
        "驾驶舱",
        "可视化",
        "报表",
        "图表",
        "统计",
    ]) {
        "data"
    } else if has(&[
        "计算器",
        "工具",
        "记事本",
        "转换器",
        "二维码",
        "生成器",
        "编辑器",
        "闹钟",
        "倒计时",
    ]) {
        "tool"
    } else {
        ""
    }
}

/// 任务画像过滤：domains 为空 = 手动全量检查；非空时只保留域名命中的项。
fn domain_selected(filter: &[String], domain: &str) -> bool {
    filter.is_empty() || (!domain.is_empty() && filter.iter().any(|d| d == domain))
}

/// ISO8601（GitHub `2026-11-19T08:00:00Z`）→ Unix 毫秒。
/// 只支持 GitHub commits 返回的固定格式；解析失败返回 None（宁可不提示，也不误报）。
fn iso8601_to_unix_ms(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let mon: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: u32 = s.get(11..13)?.parse().ok()?;
    let min: u32 = s.get(14..16)?.parse().ok()?;
    let sec: u32 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&mon) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    let days = days_from_civil(year, mon, day);
    let secs = days * 86_400 + (hour as i64) * 3_600 + (min as i64) * 60 + sec as i64;
    if secs < 0 {
        return None;
    }
    Some(secs as u64 * 1000)
}

/// Howard Hinnant 的 days_from_civil（1970-01-01 起的天数，支持负数年份）。
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn file_mtime_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 本地来源读取
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct SkillSource {
    #[serde(default)]
    source: String,
    #[serde(default)]
    owner: String,
    #[serde(default)]
    repo: String,
}

struct LocalSkill {
    id: String,
    name: String,
    version: String,
    description: String,
    dir: PathBuf,
    source: SkillSource,
}

/// 扫描已安装技能里「有来源回执」的项（散装 md / 手工 zip 包天然跳过）。
fn installed_skills_with_source() -> Vec<LocalSkill> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(crate::skills::skills_dir()) else {
        return out;
    };
    for e in entries.flatten() {
        let dir = e.path();
        if !dir.is_dir() {
            continue;
        }
        let manifest_path = dir.join("manifest.json");
        let prompt_path = dir.join("prompt.md");
        if !(manifest_path.is_file() && prompt_path.is_file()) {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(id) = v.get("id").and_then(|x| x.as_str()).map(|s| s.to_string()) else {
            continue;
        };
        let Ok(src_raw) = std::fs::read_to_string(dir.join(".source.json")) else {
            continue;
        };
        let Ok(source) = serde_json::from_str::<SkillSource>(&src_raw) else {
            continue;
        };
        if source.source != "gitee" {
            continue;
        }
        if parse_repo(&format!("{}/{}", source.owner, source.repo)).is_none() {
            continue;
        }
        out.push(LocalSkill {
            id,
            name: v
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string(),
            version: v
                .get("version")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string(),
            description: v
                .get("description")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string(),
            dir,
            source,
        });
    }
    out
}

struct LocalPlugin {
    id: String,
    name: String,
    version: String,
    description: String,
    repo: String,
    installed_at: u64,
}

/// 扫描 github-scavenge 安装的插件（内置插件 / 手工 zip 无仓库来源，跳过）。
fn installed_plugins_with_source() -> Vec<LocalPlugin> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(crate::commands::plugins::plugins_dir()) else {
        return out;
    };
    for e in entries.flatten() {
        let dir = e.path();
        if !dir.is_dir() {
            continue;
        }
        let name = dir
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.starts_with('.') {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(dir.join("plugin.json")) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(id) = v.get("id").and_then(|x| x.as_str()).map(|s| s.to_string()) else {
            continue;
        };

        // 来源：.contract.json 的 repo（scavenge 安装）优先，其次 plugin.json 的 ghRepo。
        let mut repo = String::new();
        let mut installed_at = 0u64;
        let mut builtin = false;
        if let Ok(c_raw) = std::fs::read_to_string(dir.join(".contract.json")) {
            if let Ok(c) = serde_json::from_str::<serde_json::Value>(&c_raw) {
                repo = c
                    .get("repo")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();
                installed_at = c.get("installedAt").and_then(|x| x.as_u64()).unwrap_or(0);
                builtin = c.get("builtin").and_then(|x| x.as_bool()).unwrap_or(false);
            }
        }
        if builtin {
            continue; // 内置插件随应用升级，不走上游巡检
        }
        if repo.is_empty() {
            repo = v
                .get("ghRepo")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
        }
        if parse_repo(&repo).is_none() {
            continue;
        }
        if installed_at == 0 {
            installed_at = file_mtime_ms(&dir.join("plugin.json"));
        }
        out.push(LocalPlugin {
            id,
            name: v
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string(),
            version: v
                .get("version")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string(),
            description: v
                .get("description")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string(),
            repo,
            installed_at,
        });
    }
    out
}

// ---------------------------------------------------------------------------
// 上游巡检
// ---------------------------------------------------------------------------

/// 技能：按安装时同一取源链路拉上游 prompt.md，字节不同 = 有更新。
/// 只读、不落盘；网络失败静默跳过。
async fn check_skill_updates(filter: &[String]) -> Vec<UpgradeCandidate> {
    let mut out = Vec::new();
    for s in installed_skills_with_source() {
        let domain = infer_domain(&format!("{} {} {}", s.id, s.name, s.description));
        if !domain_selected(filter, domain) {
            continue;
        }
        let Some((owner, repo)) = parse_repo(&format!("{}/{}", s.source.owner, s.source.repo))
        else {
            continue;
        };
        let (bytes, tag) = crate::skills::peek_gitee_skill_upstream(&owner, &repo).await;
        let Some(upstream_bytes) = bytes else {
            continue;
        };
        let local = std::fs::read(s.dir.join("prompt.md")).unwrap_or_default();
        if upstream_bytes == local {
            continue;
        }
        out.push(UpgradeCandidate {
            kind: "skill".to_string(),
            id: s.id.clone(),
            name: if s.name.is_empty() {
                s.id.clone()
            } else {
                s.name.clone()
            },
            current_version: s.version.clone(),
            latest_version: tag.clone(),
            source: "gitee".to_string(),
            repo: format!("{owner}/{repo}"),
            reason: if tag.is_empty() {
                "上游 prompt.md 有更新".to_string()
            } else {
                format!("上游发布新版本 {tag}")
            },
            installed_at: file_mtime_ms(&s.dir.join("manifest.json")),
            domain: domain.to_string(),
        });
    }
    out
}

/// 插件：GitHub 最新提交时间晚于本地安装时间 = 上游有更新。
/// 只取 1 条 commit（1 次 API 请求），限流 / 404 静默跳过。
async fn check_plugin_updates(filter: &[String]) -> Vec<UpgradeCandidate> {
    let mut out = Vec::new();
    for p in installed_plugins_with_source() {
        let domain = infer_domain(&format!("{} {} {}", p.id, p.name, p.description));
        if !domain_selected(filter, domain) {
            continue;
        }
        let Some((owner, repo)) = parse_repo(&p.repo) else {
            continue;
        };
        let Some((sha, date_ms)) = github_latest_commit(&owner, &repo).await else {
            continue;
        };
        // 留 60s 容差：安装时间取自本地时钟，避免刚装完就误报。
        if date_ms <= p.installed_at + 60_000 {
            continue;
        }
        out.push(UpgradeCandidate {
            kind: "plugin".to_string(),
            id: p.id.clone(),
            name: if p.name.is_empty() {
                p.id.clone()
            } else {
                p.name.clone()
            },
            current_version: p.version.clone(),
            latest_version: sha.chars().take(7).collect(),
            source: "github".to_string(),
            repo: format!("{owner}/{repo}"),
            reason: "上游仓库有新提交".to_string(),
            installed_at: p.installed_at,
            domain: domain.to_string(),
        });
    }
    out
}

/// GitHub 最新提交 → (sha, 提交时间毫秒)。任何异常返回 None。
async fn github_latest_commit(owner: &str, repo: &str) -> Option<(String, u64)> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .user_agent("WebToExeLhm/1.0 (Windows; update check)")
        .build()
        .ok()?;
    let url = format!("{GITHUB_API}/repos/{owner}/{repo}/commits?per_page=1");
    let resp = client.get(&url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    let arr: Vec<serde_json::Value> = serde_json::from_str(&body).ok()?;
    let first = arr.first()?;
    let sha = first.get("sha").and_then(|x| x.as_str())?.to_string();
    let date = first
        .get("commit")?
        .get("committer")?
        .get("date")?
        .as_str()?;
    Some((sha, iso8601_to_unix_ms(date)?))
}

// ---------------------------------------------------------------------------
// IPC 命令
// ---------------------------------------------------------------------------

/// 巡检已安装技能/插件的上游更新。
/// `domains`：当前任务画像的 top 域；空 = 手动全量检查。
#[tauri::command]
pub async fn check_installed_updates(
    domains: Option<Vec<String>>,
) -> Result<Vec<UpgradeCandidate>, AppError> {
    let filter: Vec<String> = domains
        .unwrap_or_default()
        .into_iter()
        .map(|d| d.trim().to_lowercase())
        .filter(|d| !d.is_empty())
        .collect();

    let mut out = Vec::new();
    out.extend(check_skill_updates(&filter).await);
    out.extend(check_plugin_updates(&filter).await);
    out.sort_by(|a, b| a.kind.cmp(&b.kind).then_with(|| a.name.cmp(&b.name)));
    Ok(out)
}

/// 确认升级：用户点【升级】后才走到这里。
#[tauri::command]
pub async fn upgrade_installed(kind: String, id: String) -> Result<UpgradeOutcome, AppError> {
    match kind.as_str() {
        "skill" => upgrade_skill(&id).await,
        "plugin" => upgrade_plugin(&id).await,
        _ => Err(AppError::new("UPGRADE_KIND", "不支持的升级类型")),
    }
}

/// 技能升级：先把旧目录整体备份到技能目录外，再重装；失败自动还原。
async fn upgrade_skill(id: &str) -> Result<UpgradeOutcome, AppError> {
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
    {
        return Err(AppError::new("SKILL_INVALID", "非法的技能名"));
    }
    let dir = crate::skills::skills_dir().join(id);
    if !dir.is_dir() {
        return Err(AppError::new(
            "SKILL_NOT_FOUND",
            format!("技能 {id} 不存在"),
        ));
    }
    let src_raw = std::fs::read_to_string(dir.join(".source.json"))
        .map_err(|_| AppError::new("UPGRADE_NO_SOURCE", "该技能没有上游来源，无法升级"))?;
    let src: SkillSource = serde_json::from_str(&src_raw)
        .map_err(|_| AppError::new("UPGRADE_NO_SOURCE", "技能来源记录损坏，无法升级"))?;
    let (owner, repo) = parse_repo(&format!("{}/{}", src.owner, src.repo))
        .ok_or_else(|| AppError::new("UPGRADE_NO_SOURCE", "技能来源仓库非法，无法升级"))?;

    // 备份目录放在 skills/ 之外（skills 扫描会把带 manifest+prompt 的目录当技能）。
    let backup_root = crate::toolchain::manager::app_data_root().join("upgrade-backups");
    std::fs::create_dir_all(&backup_root)
        .map_err(|e| AppError::internal().with_detail(format!("创建备份目录失败：{e}")))?;
    let backup = backup_root.join(format!("skill-{id}-{}", now_millis()));
    std::fs::rename(&dir, &backup)
        .map_err(|e| AppError::internal().with_detail(format!("备份旧技能失败：{e}")))?;

    match crate::skills::install_skill_from_gitee(owner.clone(), repo.clone()).await {
        Ok(meta) => {
            let _ = std::fs::remove_dir_all(&backup);
            Ok(UpgradeOutcome {
                kind: "skill".to_string(),
                id: meta.name.clone(),
                name: meta.title,
                version: meta.version,
            })
        }
        Err(e) => {
            // 回滚：清掉半成品，把备份放回原处
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::rename(&backup, &dir);
            Err(AppError::new(
                "UPGRADE_FAILED",
                format!("升级失败，已回滚到旧版本：{e}"),
            ))
        }
    }
}

/// 插件升级：复用原 id + enabled，重新拉取仓库并原子替换（内部失败自动回滚）。
async fn upgrade_plugin(id: &str) -> Result<UpgradeOutcome, AppError> {
    let dir =
        crate::commands::plugins::find_plugin_dir(&crate::commands::plugins::plugins_dir(), id)
            .ok_or_else(|| AppError::new("PLUGIN_NOT_FOUND", format!("插件 {id} 不存在")))?;

    let raw = std::fs::read_to_string(dir.join("plugin.json"))
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let v: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| AppError::internal().with_detail(format!("plugin.json 解析失败：{e}")))?;
    let repo = v
        .get("ghRepo")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            std::fs::read_to_string(dir.join(".contract.json"))
                .ok()
                .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
                .and_then(|c| {
                    c.get("repo")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string())
                })
        })
        .unwrap_or_default();
    if parse_repo(&repo).is_none() {
        return Err(AppError::new(
            "UPGRADE_NO_SOURCE",
            "该插件没有上游仓库来源，无法升级",
        ));
    }
    let enabled = v.get("enabled").and_then(|x| x.as_bool()).unwrap_or(true);
    let keyword = v
        .get("name")
        .and_then(|x| x.as_str())
        .unwrap_or(id)
        .to_string();

    let info = crate::commands::plugins::github_skill_to_plugin_in_ex(
        &crate::commands::plugins::plugins_dir(),
        &repo,
        &keyword,
        Some((id.to_string(), enabled)),
    )
    .await?;

    Ok(UpgradeOutcome {
        kind: "plugin".to_string(),
        id: info.id,
        name: info.name,
        version: info.version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_parse_accepts_url_and_full_name() {
        assert_eq!(
            parse_repo("https://github.com/owner/repo.git"),
            Some(("owner".to_string(), "repo".to_string()))
        );
        assert_eq!(
            parse_repo("owner/repo"),
            Some(("owner".to_string(), "repo".to_string()))
        );
        assert!(parse_repo("https://github.com/only-owner").is_none());
        assert!(parse_repo("owner/../escape").is_none());
        assert!(parse_repo("").is_none());
    }

    #[test]
    fn domain_inference_priority_matches_task_profile() {
        assert_eq!(infer_domain("OCR 车牌识别工具"), "vision");
        assert_eq!(infer_domain("网页爬虫与 API 抓取"), "network");
        assert_eq!(infer_domain("音乐播放器"), "audio");
        assert_eq!(infer_domain("贪吃蛇小游戏"), "game");
        assert_eq!(infer_domain("数据大屏看板"), "data");
        assert_eq!(infer_domain("二维码生成器"), "tool");
        assert_eq!(infer_domain("纯文本技能"), "");
    }

    #[test]
    fn domain_filter_empty_means_check_all() {
        assert!(domain_selected(&[], ""));
        assert!(domain_selected(&[], "data"));
        assert!(domain_selected(&["data".to_string()], "data"));
        assert!(!domain_selected(&["data".to_string()], "game"));
        // 域名未知的项在「按常用任务」模式下不检查，避免顺手搜无关能力
        assert!(!domain_selected(&["data".to_string()], ""));
    }

    #[test]
    fn iso_time_parses_github_format() {
        assert_eq!(iso8601_to_unix_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            iso8601_to_unix_ms("2026-11-19T00:00:00Z"),
            Some(1_795_046_400_000)
        );
        assert_eq!(
            iso8601_to_unix_ms("2026-11-19T08:30:15Z"),
            Some(1_795_046_400_000 + 8 * 3_600_000 + 30 * 60_000 + 15_000)
        );
        assert_eq!(iso8601_to_unix_ms("not-a-date"), None);
        assert_eq!(iso8601_to_unix_ms("2026-13-01T00:00:00Z"), None);
    }
}
