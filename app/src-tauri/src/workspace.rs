//! 最近项目工作区记忆：`%APPDATA%/WebToExeLhm/workspace.json`
//! 记录最近打开的 10 个项目路径 + 对应技能（C++/Python）+ 最后状态，
//! 供顶栏「🕘 历史」下拉快速切回工作区。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentProject {
    pub path: String,
    /// 最后使用的技能名（如 cpp_console / python_console），决定 C++/Python 流水线
    #[serde(default)]
    pub skill: String,
    /// 最后打开时间（epoch 毫秒）
    #[serde(default)]
    pub ts: u64,
    /// 最后状态备注（如「构建成功 · main.exe」）
    #[serde(default)]
    pub note: String,
    /// 项目展示标题（读自 `<path>/.wte/meta.json` 的 `title`，中文需求名）。
    /// 空串时前端回退用 path 末段（英文 proj_xxx）。旧记录无此字段由 serde default 兜底。
    #[serde(default)]
    pub title: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Workspace {
    #[serde(default)]
    recent: Vec<RecentProject>,
}

const MAX_RECENT: usize = 10;

fn workspace_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("workspace.json")
}

fn load() -> Workspace {
    let Ok(raw) = std::fs::read_to_string(workspace_path()) else {
        return Workspace::default();
    };
    match serde_json::from_str(&raw) {
        Ok(ws) => ws,
        Err(e) => {
            // 旧逻辑 unwrap_or_default() 静默返回空列表，用户「历史项目全没了」却无任何线索。
            // 这里保留降级（不阻断启动），但记一条 stderr 便于排查文件损坏。
            eprintln!("[wte] workspace.json 解析失败，按空列表处理：{e}");
            Workspace::default()
        }
    }
}

fn save(ws: &Workspace) -> Result<(), crate::error::AppError> {
    let path = workspace_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    }
    let body = serde_json::to_string_pretty(ws)
        .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&path, body)
        .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 同路径去重上移到最前；note 为空时保留旧状态；截断到 MAX_RECENT 条。
/// title（项目展示名）读自 meta.json，为空时保留旧值，避免旧记录被清空。
fn upsert(list: &mut Vec<RecentProject>, path: &str, skill: &str, note: &str, ts: u64, title: &str) {
    let old_note = list
        .iter()
        .find(|p| p.path == path)
        .map(|p| p.note.clone())
        .unwrap_or_default();
    let old_title = list
        .iter()
        .find(|p| p.path == path)
        .map(|p| p.title.clone())
        .unwrap_or_default();
    list.retain(|p| p.path != path);
    list.insert(
        0,
        RecentProject {
            path: path.to_string(),
            skill: skill.to_string(),
            ts,
            note: if note.trim().is_empty() {
                old_note
            } else {
                note.trim().to_string()
            },
            title: if title.trim().is_empty() {
                old_title
            } else {
                title.trim().to_string()
            },
        },
    );
    list.truncate(MAX_RECENT);
}

/// 读 `<path>/.wte/meta.json` 的 `title`（项目展示名，中文）；读不到返回空串。
fn meta_title(path: &str) -> String {
    let meta = std::path::Path::new(path).join(".wte").join("meta.json");
    let Ok(raw) = std::fs::read_to_string(&meta) else {
        return String::new();
    };
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v.get("title").and_then(|t| t.as_str()).map(|s| s.to_string()))
        .unwrap_or_default()
}

/// 最近项目列表（新→旧，最多 10 条）。
pub fn recent_projects() -> Vec<RecentProject> {
    load().recent
}

/// 从最近项目列表里彻底移除一条（只删记录，绝不碰磁盘目录）。
/// 用于项目列表里的「删除」：失效目录（打不开的旧项）也能清掉，不再占位。
pub fn forget(path: &str) -> Result<(), crate::error::AppError> {
    let target = norm_path(path);
    if target.is_empty() {
        return Ok(());
    }
    let mut ws = load();
    let before = ws.recent.len();
    ws.recent.retain(|p| norm_path(&p.path) != target);
    if ws.recent.len() == before {
        return Ok(());
    }
    save(&ws)
}

/// 路径规范化：去 `\\?\` 前缀、斜杠统一、去尾部斜杠、忽略大小写。
fn norm_path(s: &str) -> String {
    let mut t = s.trim().replace('/', "\\");
    if let Some(stripped) = t.strip_prefix(r"\\?\") {
        t = stripped.to_string();
    }
    while t.ends_with('\\') && t.len() > 2 {
        t.pop();
    }
    t.to_lowercase()
}

/// 记录一次项目打开（或状态更新）。
pub fn record_open(path: &str, skill: &str, note: &str) -> Result<(), crate::error::AppError> {
    let path = path.trim();
    if path.is_empty() {
        return Ok(());
    }
    let mut ws = load();
    let title = meta_title(path);
    upsert(&mut ws.recent, path, skill, note, now_ms(), &title);
    save(&ws)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(path: &str, note: &str, ts: u64) -> RecentProject {
        RecentProject {
            path: path.to_string(),
            skill: "cpp_console".to_string(),
            ts,
            note: note.to_string(),
            title: String::new(),
        }
    }

    /// 同路径去重并上移到最前，技能与时间戳同步更新。
    #[test]
    fn upsert_dedups_and_moves_to_front() {
        let mut list = vec![item("a", "构建成功 · a.exe", 1), item("b", "", 2)];
        upsert(&mut list, "b", "python_console", "", 3, "");
        assert_eq!(list[0].path, "b");
        assert_eq!(list[0].skill, "python_console");
        assert_eq!(list[0].ts, 3);
        assert_eq!(list.len(), 2);
    }

    /// note 为空时保留旧状态；非空时覆盖。
    #[test]
    fn upsert_keeps_old_note_when_empty() {
        let mut list = vec![item("a", "构建成功", 1)];
        upsert(&mut list, "a", "cpp_console", "", 2, "");
        assert_eq!(list[0].note, "构建成功");
        upsert(&mut list, "a", "cpp_console", "构建成功 · main.exe", 3, "");
        assert_eq!(list[0].note, "构建成功 · main.exe");
    }

    /// 最多保留 10 条，最新的在最前。
    #[test]
    fn upsert_truncates_to_ten() {
        let mut list = Vec::new();
        for i in 0..15 {
            upsert(&mut list, &format!("p{i}"), "cpp_console", "", i as u64, "");
        }
        assert_eq!(list.len(), MAX_RECENT);
        assert_eq!(list[0].path, "p14");
        assert_eq!(list[9].path, "p5");
    }

    /// 路径规范化：大小写、正反斜杠、尾部斜杠、\\?\ 前缀都不影响比对。
    #[test]
    fn norm_path_ignores_case_and_slashes() {
        assert_eq!(norm_path(r"\\?\E:\Foo\Bar\"), norm_path("e:/foo/bar"));
        assert_eq!(norm_path("E:\\Foo\\Bar"), "e:\\foo\\bar");
    }

    /// 删除是「真删」：整条从列表移除，不留空占位；路径比对走规范化。
    #[test]
    fn forget_removes_entry_completely() {
        let mut list = vec![item("E:\\a", "", 1), item("E:\\b", "", 2)];
        let target = norm_path("e:/b/");
        list.retain(|p| norm_path(&p.path) != target);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].path, "E:\\a");
        assert!(!list.iter().any(|p| norm_path(&p.path) == target));
    }
}
