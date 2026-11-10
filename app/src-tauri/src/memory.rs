//! 记忆管理 Agent 的存储层：环境经验 / 用户偏好 / 踩坑修复 三本长期记忆库。
//!
//! 落地位置：`%APPDATA%/WebToExe/memory/` 下的
//! `env_memory.json`、`user_prefs.json`、`error_fixes.json`。
//! 全部是纯 JSON 数组，单库上限 [`CAP`] 条，写入时按 key 去重并刷新时间戳（新的在前）。
//! 不在这里做「每周总结压缩」——那一步需要大模型参与，由前端触发后整库回写。

use crate::error::AppError;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// 单库条数上限：超过后丢弃最旧的记录（防止 Prompt 与磁盘无限膨胀）
pub const CAP: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvMemory {
    /// 库名（如 opencv）
    pub lib: String,
    /// 已部署的库目录绝对路径
    pub path: String,
    /// 首次记录时所在项目根
    pub project: String,
    pub ts: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefMemory {
    pub key: String,
    pub value: String,
    pub ts: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixMemory {
    /// 报错特征（截断后的首个错误行）
    pub error: String,
    /// 生效的修复要点
    pub fix: String,
    pub ts: u64,
}

#[derive(Debug, Serialize)]
pub struct MemoryBundle {
    pub env: Vec<EnvMemory>,
    pub prefs: Vec<PrefMemory>,
    pub fixes: Vec<FixMemory>,
}

fn memory_dir() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("memory")
}

fn memory_file(name: &str) -> PathBuf {
    memory_dir().join(name)
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 读取一个记忆库：文件不存在或内容损坏都当作空库（记忆缺失不能阻断启动）
fn load<T: DeserializeOwned>(name: &str) -> Vec<T> {
    let path = memory_file(name);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save<T: Serialize>(name: &str, items: &[T]) -> Result<(), AppError> {
    let dir = memory_dir();
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let raw = serde_json::to_string_pretty(items)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(memory_file(name), raw)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))
}

/// 去重插入：同 key 的旧记录删除，新记录放最前，整体截断到 CAP。
pub fn upsert<T, F>(items: &mut Vec<T>, mut matches: F, value: T)
where
    F: FnMut(&T) -> bool,
{
    items.retain(|it| !matches(it));
    items.insert(0, value);
    if items.len() > CAP {
        items.truncate(CAP);
    }
}

/// 启动自检：剔除 env_memory.json 中路径已不存在的环境记忆。
///
/// 这些记录会在后续构建里被当作「已部署库」重新注入 -I / -L / -l；
/// 如果目录早已删除，就是纯污染源，启动时一次性清掉。
pub fn sanitize_env_memory() -> usize {
    let items = load::<EnvMemory>("env_memory.json");
    if items.is_empty() {
        return 0;
    }
    let before = items.len();
    let kept: Vec<EnvMemory> = items
        .into_iter()
        .filter(|it| PathBuf::from(&it.path).is_dir())
        .collect();
    let removed = before - kept.len();
    if removed > 0 {
        let _ = save("env_memory.json", &kept);
    }
    removed
}

/// memory_load() -> { env, prefs, fixes }
#[tauri::command]
pub async fn memory_load() -> Result<MemoryBundle, AppError> {
    Ok(MemoryBundle {
        env: load::<EnvMemory>("env_memory.json"),
        prefs: load::<PrefMemory>("user_prefs.json"),
        fixes: load::<FixMemory>("error_fixes.json"),
    })
}

/// memory_remember_env({ lib, path, project }) -> { ok, count }
#[tauri::command]
pub async fn memory_remember_env(
    lib: String,
    path: String,
    project: String,
) -> Result<usize, AppError> {
    let mut items = load::<EnvMemory>("env_memory.json");
    let key = lib.to_lowercase();
    let p = path.clone();
    let ts = now_secs();
    upsert(
        &mut items,
        |it| it.lib.to_lowercase() == key && it.path == p,
        EnvMemory { lib, path, project, ts },
    );
    // 同名库换了路径：旧的同 lib 记录也清掉，避免指向已失效目录
    let mut seen = false;
    items.retain(|it| {
        if it.lib.to_lowercase() != key {
            return true;
        }
        if !seen {
            seen = true;
            return true;
        }
        false
    });
    save("env_memory.json", &items)?;
    Ok(items.len())
}

/// memory_remember_pref({ key, value }) -> { ok, count }
#[tauri::command]
pub async fn memory_remember_pref(key: String, value: String) -> Result<usize, AppError> {
    let mut items = load::<PrefMemory>("user_prefs.json");
    let k = key.clone();
    upsert(
        &mut items,
        |it| it.key == k,
        PrefMemory { key, value, ts: now_secs() },
    );
    save("user_prefs.json", &items)?;
    Ok(items.len())
}

/// memory_remember_fix({ error, fix }) -> { ok, count }
#[tauri::command]
pub async fn memory_remember_fix(error: String, fix: String) -> Result<usize, AppError> {
    let mut items = load::<FixMemory>("error_fixes.json");
    let head: String = error.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim().chars().take(120).collect();
    let h = head.clone();
    upsert(
        &mut items,
        |it| it.error == h,
        FixMemory { error: head, fix, ts: now_secs() },
    );
    save("error_fixes.json", &items)?;
    Ok(items.len())
}

/// memory_capture_env({ root }) -> { ok, added }
///
/// 扫描项目内已部署的第三方库目录（dep_fetch 的产物），把「库名 → 路径」沉淀成环境经验。
#[tauri::command]
pub async fn memory_capture_env(root: String) -> Result<usize, AppError> {
    let root_path = PathBuf::from(&root);
    if !root_path.is_dir() {
        return Ok(0);
    }
    let libs = crate::builder::dep_fetch::scan_deployed_lib_dirs(&root_path);
    if libs.is_empty() {
        return Ok(0);
    }
    let mut items = load::<EnvMemory>("env_memory.json");
    let mut added = 0usize;
    for lib in libs {
        let name = lib
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("lib")
            .to_string();
        let path = lib.to_string_lossy().to_string();
        let key = name.to_lowercase();
        let exists = items.iter().any(|it| it.lib.to_lowercase() == key && it.path == path);
        if exists {
            continue;
        }
        items.insert(
            0,
            EnvMemory { lib: name, path, project: root.clone(), ts: now_secs() },
        );
        added += 1;
    }
    if items.len() > CAP {
        items.truncate(CAP);
    }
    if added > 0 {
        save("env_memory.json", &items)?;
    }
    Ok(added)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, PartialEq, Debug)]
    struct Item {
        key: String,
        ts: u64,
    }

    #[test]
    fn upsert_replaces_same_key_and_caps() {
        let mut items: Vec<Item> = (0..3)
            .map(|i| Item { key: format!("k{i}"), ts: 0 })
            .collect();
        upsert(&mut items, |it| it.key == "k1", Item { key: "k1".into(), ts: 9 });
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].key, "k1");
        assert_eq!(items[0].ts, 9);
        assert_eq!(items.iter().filter(|i| i.key == "k1").count(), 1);
    }
}
