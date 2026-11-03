//! 最近项目工作区记忆：`%APPDATA%/WebToExe/workspace.json`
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
    serde_json::from_str(&raw).unwrap_or_default()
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
fn upsert(list: &mut Vec<RecentProject>, path: &str, skill: &str, note: &str, ts: u64) {
    let old_note = list
        .iter()
        .find(|p| p.path == path)
        .map(|p| p.note.clone())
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
        },
    );
    list.truncate(MAX_RECENT);
}

/// 最近项目列表（新→旧，最多 10 条）。
pub fn recent_projects() -> Vec<RecentProject> {
    load().recent
}

/// 记录一次项目打开（或状态更新）。
pub fn record_open(path: &str, skill: &str, note: &str) -> Result<(), crate::error::AppError> {
    let path = path.trim();
    if path.is_empty() {
        return Ok(());
    }
    let mut ws = load();
    upsert(&mut ws.recent, path, skill, note, now_ms());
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
        }
    }

    /// 同路径去重并上移到最前，技能与时间戳同步更新。
    #[test]
    fn upsert_dedups_and_moves_to_front() {
        let mut list = vec![item("a", "构建成功 · a.exe", 1), item("b", "", 2)];
        upsert(&mut list, "b", "python_console", "", 3);
        assert_eq!(list[0].path, "b");
        assert_eq!(list[0].skill, "python_console");
        assert_eq!(list[0].ts, 3);
        assert_eq!(list.len(), 2);
    }

    /// note 为空时保留旧状态；非空时覆盖。
    #[test]
    fn upsert_keeps_old_note_when_empty() {
        let mut list = vec![item("a", "构建成功", 1)];
        upsert(&mut list, "a", "cpp_console", "", 2);
        assert_eq!(list[0].note, "构建成功");
        upsert(&mut list, "a", "cpp_console", "构建成功 · main.exe", 3);
        assert_eq!(list[0].note, "构建成功 · main.exe");
    }

    /// 最多保留 10 条，最新的在最前。
    #[test]
    fn upsert_truncates_to_ten() {
        let mut list = Vec::new();
        for i in 0..15 {
            upsert(&mut list, &format!("p{i}"), "cpp_console", "", i as u64);
        }
        assert_eq!(list.len(), MAX_RECENT);
        assert_eq!(list[0].path, "p14");
        assert_eq!(list[9].path, "p5");
    }
}
