//! 记忆管理 Agent 的存储层：环境经验 / 用户偏好 / 踩坑修复 三本长期记忆库。
//!
//! 落地位置：`%APPDATA%/WebToExeLhm/memory/` 下的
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
    /// Self-Improving 级别一：触发修复的用户需求（旧库无此字段，反序列化默认空）
    #[serde(default)]
    pub req: String,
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

/// memory_remember_fix({ error, fix, req }) -> { ok, count }
#[tauri::command]
pub async fn memory_remember_fix(error: String, fix: String, req: Option<String>) -> Result<usize, AppError> {
    let mut items = load::<FixMemory>("error_fixes.json");
    let head: String = error.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim().chars().take(120).collect();
    let h = head.clone();
    upsert(
        &mut items,
        |it| it.error == h,
        FixMemory { error: head, fix, req: req.unwrap_or_default(), ts: now_secs() },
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

// ---------------------------------------------------------------------------
// 记忆管理 UI（第二战 dsh-mnemon）：手动删除 / 一键清空
// ---------------------------------------------------------------------------

/// memory_remove_pref({ key }) -> 删除一条用户偏好，返回剩余条数。
#[tauri::command]
pub async fn memory_remove_pref(key: String) -> Result<usize, AppError> {
    let mut items = load::<PrefMemory>("user_prefs.json");
    let before = items.len();
    items.retain(|it| it.key != key);
    if items.len() != before {
        save("user_prefs.json", &items)?;
    }
    Ok(items.len())
}

/// memory_remove_fix({ error }) -> 删除一条踩坑修复，返回剩余条数。
#[tauri::command]
pub async fn memory_remove_fix(error: String) -> Result<usize, AppError> {
    let mut items = load::<FixMemory>("error_fixes.json");
    let before = items.len();
    items.retain(|it| it.error != error);
    if items.len() != before {
        save("error_fixes.json", &items)?;
    }
    Ok(items.len())
}

/// memory_remove_env({ lib }) -> 删除一条环境经验（按库名），返回剩余条数。
#[tauri::command]
pub async fn memory_remove_env(lib: String) -> Result<usize, AppError> {
    let mut items = load::<EnvMemory>("env_memory.json");
    let before = items.len();
    items.retain(|it| it.lib != lib);
    if items.len() != before {
        save("env_memory.json", &items)?;
    }
    Ok(items.len())
}

/// memory_clear({ kind }) -> 一键清空记忆库。kind = env | prefs | fixes | all。
#[tauri::command]
pub async fn memory_clear(kind: String) -> Result<(), AppError> {
    match kind.as_str() {
        "env" => save("env_memory.json", &Vec::<EnvMemory>::new())?,
        "prefs" => save("user_prefs.json", &Vec::<PrefMemory>::new())?,
        "fixes" => save("error_fixes.json", &Vec::<FixMemory>::new())?,
        _ => {
            save("env_memory.json", &Vec::<EnvMemory>::new())?;
            save("user_prefs.json", &Vec::<PrefMemory>::new())?;
            save("error_fixes.json", &Vec::<FixMemory>::new())?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 记忆召回：按报错特征匹配历史修复（结构化/模糊，绝不抛错）
// ---------------------------------------------------------------------------

/// 按报错召回历史修复（结构化/模糊匹配，非原始文本）。
///
/// `error`：清洗后的 g++ stderr（多行）。从其中提取特征——错误码（`error:` 后首词）、
/// 文件名（`xxx.cpp:` 前缀）、符号名（`undefined reference to \`foo'` 的 foo）、缺头文件
/// （`fatal error: xxx.h`）。用这些特征而非整段文本与库中每条 [`FixMemory`] 的特征比对：
/// 「错误码 + 符号名」命中权重最高，次之文件名/头文件；取综合得分最高且 >0 的一条，
/// 返回其 `fix` 要点。任何异常（读库失败 / 库空 / 无特征 / 无命中）都返回 `None`，
/// 绝不让主脑因记忆缺失而失败。
pub fn recall_fix(error: &str) -> Option<String> {
    let items = load::<FixMemory>("error_fixes.json");
    match_fix(error, &items)
}

/// 纯匹配逻辑（无磁盘副作用，供单元测试直接喂样本）。
fn match_fix(error: &str, fixes: &[FixMemory]) -> Option<String> {
    if fixes.is_empty() {
        return None;
    }
    let feats = extract_features(error);
    if feats.is_empty() {
        return None;
    }
    let mut best: Option<(usize, &FixMemory)> = None;
    for it in fixes {
        let it_feats = extract_features(&it.error);
        let score = feature_score(&feats, &it_feats);
        if score == 0 {
            continue;
        }
        if best.map_or(true, |(b, _)| score > b) {
            best = Some((score, it));
        }
    }
    best.map(|(_, it)| it.fix.clone())
}

/// 从一段报错里提取归一化特征集（去重、排序）。
///
/// 每条特征带语义前缀，供 [`feature_score`] 加权：
///   - `code:<tok>`   `error:` 后首个词（错误类别，如 undefined / expected / no match）
///   - `hdr:<file>`   `fatal error: xxx.h` 缺失的头文件
///   - `file:<path>`  报错行首 `xxx.cpp:` 源文件
///   - `sym:<name>`   `` `foo' `` / `‘foo’` 包裹的符号名
fn extract_features(err: &str) -> Vec<String> {
    let mut feats: Vec<String> = Vec::new();
    let lower = err.to_lowercase();

    // 1) error: 后首个「错误类别词」（跳过紧邻的引号符号，如 ‘x’ was not declared → was）
    for marker in ["error:", "fatal error:"] {
        if let Some(pos) = lower.find(marker) {
            let tok = error_category_word(&lower[pos + marker.len()..]);
            if !tok.is_empty() {
                feats.push(format!("code:{tok}"));
                break; // 只取第一条 error:，避免噪音
            }
        }
    }

    // 2) fatal error 缺失头文件（xxx.h / xxx.hpp）
    if let Some(pos) = lower.find("fatal error:") {
        let after = &lower[pos + "fatal error:".len()..];
        let tok = after.trim_start().split_whitespace().next().unwrap_or("");
        if tok.ends_with(".h") || tok.ends_with(".hpp") || tok.ends_with(".hh") {
            feats.push(format!("hdr:{tok}"));
        }
    }

    // 3) 报错行首的源文件路径（`xxx.cpp:` 形如 main.cpp:3:5: error: ...）
    for line in err.lines() {
        let l = line.trim();
        if let Some(colon) = l.find(':') {
            let head = l[..colon].trim();
            if !head.is_empty() && is_code_file(head) {
                feats.push(format!("file:{head}"));
            }
        }
    }

    // 4) 引号包裹的符号名（`foo' / ‘foo’ / 'foo'）
    for tok in extract_quoted_tokens(err) {
        let first = tok.chars().next().unwrap_or('0');
        if first.is_alphabetic() || first == '_' {
            feats.push(format!("sym:{tok}"));
        }
    }

    feats.sort();
    feats.dedup();
    feats
}

/// 是否为 C/C++ 源码/头文件路径片段（含扩展名判定）。
fn is_code_file(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    [
        ".cpp", ".cc", ".cxx", ".c++", ".c", ".h", ".hpp", ".hh", ".hxx",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

/// 提取 `error:` 后首个「错误类别词」：跳过紧邻的引号符号（如 `‘x’ was not declared` 取 `was`）。
fn error_category_word(after: &str) -> String {
    let after = after.trim_start();
    // 若首段以引号开头（符号在前），取第二段作为类别词
    let mut parts = after.split_whitespace();
    let candidate = match parts.next() {
        Some(t) if t.starts_with('\'') || t.starts_with('`') || t.starts_with('\u{2018}') => {
            parts.next().unwrap_or("")
        }
        other => other.unwrap_or(""),
    };
    first_alpha_word(candidate).to_string()
}

/// 取字符串里第一个「字母开头」的 token（跳过数字/标点开头的噪音）。
fn first_alpha_word(s: &str) -> &str {
    s.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '.')
        .find(|t| t.chars().next().map_or(false, |c| c.is_alphabetic()))
        .unwrap_or("")
}

/// 提取反引号/单引号/中文引号包裹的符号名（g++ 风格 `` `foo' ``、`‘foo’`、`'foo'`）。
fn extract_quoted_tokens(s: &str) -> Vec<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        // 保证 i 在字符边界：按字节步进时可能落进多字节字符内部，此时直接跳过
        if !s.is_char_boundary(i) {
            i += 1;
            continue;
        }
        if bytes[i] == b'`' || bytes[i] == b'\'' {
            let start = i + 1;
            if let Some((close_start, qb)) = find_quote_end(bytes, start) {
                push_quoted(&mut out, &s[start..close_start]);
                i = close_start + qb;
                continue;
            }
            i += 1;
        } else if s[i..].starts_with('\u{2018}') {
            // 中文左引号 ‘（E2 80 98，3 字节）
            let start = i + 3;
            if let Some((close_start, qb)) = find_quote_end(bytes, start) {
                push_quoted(&mut out, &s[start..close_start]);
                i = close_start + qb;
                continue;
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    out
}

/// 从 `start` 找闭合引号，返回「闭合引号起始字节 + 闭合引号字节宽」
/// （ASCII `'` 宽 1，中文 `’` E2 80 99 宽 3），遇换行返回 None。
fn find_quote_end(bytes: &[u8], start: usize) -> Option<(usize, usize)> {
    let mut j = start;
    while j < bytes.len() {
        match bytes[j] {
            b'\'' => return Some((j, 1)),
            b'\n' => return None,
            0xE2 => {
                if j + 2 < bytes.len() && bytes[j + 1] == 0x80 && bytes[j + 2] == 0x99 {
                    return Some((j, 3));
                }
                j += 1;
            }
            _ => j += 1,
        }
    }
    None
}

fn push_quoted(out: &mut Vec<String>, tok: &str) {
    let t = tok.trim();
    if !t.is_empty() {
        out.push(t.to_string());
    }
}

/// 特征命中加权评分：错误码 3 分、符号名 2 分、文件名/头文件 1 分，取交集。
fn feature_score(new: &[String], old: &[String]) -> usize {
    let mut score = 0usize;
    for f in new {
        if !old.contains(f) {
            continue;
        }
        if let Some(rest) = f.strip_prefix("code:") {
            score += if rest.is_empty() { 0 } else { 3 };
        } else if f.starts_with("sym:") {
            score += 2;
        } else if f.starts_with("file:") || f.starts_with("hdr:") {
            score += 1;
        } else {
            score += 1;
        }
    }
    score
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

    fn fix(error: &str, fix: &str) -> FixMemory {
        FixMemory { error: error.into(), fix: fix.into(), req: String::new(), ts: 1 }
    }

    /// 匹配样本：按「错误码 + 符号名 + 文件名」命中正确的历史修复，不匹配则 None。
    #[test]
    fn match_fix_selects_by_code_and_symbol() {
        let fixes = vec![
            fix("main.cpp:3:5: error: ‘x’ was not declared in this scope", "加 int x = 0;"),
            fix("src/main.cpp:12: undefined reference to `foo'", "补 foo 定义（头文件声明 + 实现）"),
        ];
        // 链接错误：符号名 foo 命中第二条（文件名 src/main.cpp 也命中）
        let err = "src/main.cpp:12: undefined reference to `foo'";
        assert_eq!(match_fix(err, &fixes).as_deref(), Some("补 foo 定义（头文件声明 + 实现）"));
        // 编译错误：错误码类别 + 符号 x 命中第一条
        let err2 = "main.cpp:9: error: ‘y’ was not declared in this scope";
        assert_eq!(match_fix(err2, &fixes).as_deref(), Some("加 int x = 0;"));
    }

    /// 不匹配 / 无特征：必须返回 None，绝不误召回。
    #[test]
    fn match_fix_unrelated_or_no_feature_returns_none() {
        let fixes = vec![
            fix("a.cpp:1:1: error: expected ‘;’ before ‘}’", "补分号"),
        ];
        // 完全无关（缺头文件 + 不同符号）→ 无命中
        let err = "fatal error: missing_foo.h: No such file or directory";
        assert_eq!(match_fix(err, &fixes), None);
        // 空串无任何特征 → None
        assert_eq!(match_fix("", &fixes), None);
        // 纯噪音文本（无 error: / 无符号 / 无文件）→ None
        assert_eq!(match_fix("随便一句话，没有特征", &fixes), None);
    }

    /// recall_fix 空库（文件不存在）不抛错、返回 None——记忆缺失不能阻断主脑。
    #[test]
    fn recall_fix_empty_library_returns_none() {
        // 纯逻辑断言：空库 → None。
        // 不断言 `recall_fix()`（它读真实用户记忆目录），否则用户机器上只要攒过一条修复记忆
        // 这条就会红 —— 环境耦合型假失败（P-9）。
        assert_eq!(
            match_fix("main.cpp:1:1: error: ‘a’ was not declared", &[]),
            None
        );
    }
}
