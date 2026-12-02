//! 写盘并发保护（revision check / CAS）＋ 版本台账。
//!
//! 为什么加这一层：2026-11 真机事故——两个并行会话同时改同一份统计脚本，
//! 后写的一方基于「过期的读取结果」整份覆盖，前一方刚做的改动被静默冲掉，
//! 用户完全无感知。已有的 `write_guard::judge` 只校验「本轮读过没有」，
//! 拦得住「没读就覆盖」，拦不住「读了，但读到的是旧版本」。
//!
//! 这里把语义补成 CAS（compare-and-swap）：
//! - 读文件时把内容 sha256 记下来（`read_project_files` 回传 `sha`）；
//! - 写文件时把当初读到的 sha 一起传上来（`expect_sha` / `expect_shas`）；
//! - 落盘前比对：当前磁盘 sha ≠ 期望 sha → 拒绝写入，返回 `STALE_WRITE`，绝不覆盖。
//!
//! 不传期望值 = 保持旧行为（向后兼容，单测/老调用方不受影响）。
//!
//! 另外把每次成功写入追加到 `<root>/.wte/rev_log.jsonl`：
//! `{rev, ts, tool, path, before, after}`。rev 单调递增，等于该项目的写入版本号，
//! 导出/发布可以按「点了那一刻的 rev」留快照清单，出问题能定位到具体一次写。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

/// 一次写入的期望 sha（前端把它当「我读到的那份版本」传下来）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathSha {
    pub path: String,
    pub sha: String,
}

/// 内容 sha256（十六进制小写）。空文件也有确定值，不会与「文件不存在」混淆。
pub fn sha_of_bytes(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

/// 磁盘文件 sha；文件不存在返回 `None`（与「存在但为空」区分开）。
pub fn sha_of_file(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    Some(sha_of_bytes(&bytes))
}

/// 归一化相对路径（与 `write_guard::normalize_rel` 同口径），用于期望值匹配。
fn norm(rel: &str) -> String {
    rel.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string()
}

/// 在 `expect_shas` 里找这个文件的期望 sha。
///
/// 键可能写成 `src/a.cpp`，也可能只写 `a.cpp`（write_code 的落盘路径会 strip `src/`），
/// 两种都认，避免因为路径写法差异把校验悄悄跳过。
pub fn expect_for(rel: &str, list: &Option<Vec<PathSha>>) -> Option<String> {
    let list = list.as_ref()?;
    let want = norm(rel);
    let base = want.split('/').last().unwrap_or(&want).to_string();
    for item in list {
        let key = norm(&item.path);
        let key_base = key.split('/').last().unwrap_or(&key).to_string();
        // 全路径相同，或文件名相同（调用方写带目录/不带目录两种写法都认）
        if key == want || base == key_base {
            let sha = item.sha.trim().to_lowercase();
            if !sha.is_empty() {
                return Some(sha);
            }
        }
    }
    None
}

/// CAS 校验。`expect` 为空/未传 → 直接放行（向后兼容）。
pub fn check(target: &Path, rel: &str, expect: Option<&str>) -> Result<(), AppError> {
    let Some(exp) = expect
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
    else {
        return Ok(());
    };
    // 期望 "" 表示「写之前它不该存在」（新建文件）；用特殊值 `absent` 表达更直观
    let actual = sha_of_file(target);
    let actual_str = actual.clone().unwrap_or_else(|| "absent".to_string());
    if actual_str == exp {
        return Ok(());
    }
    let short = |s: &str| -> String {
        if s.len() >= 12 {
            format!("{}…", &s[..12])
        } else {
            s.to_string()
        }
    };
    Err(AppError::new(
        "STALE_WRITE",
        format!(
            "[STALE] 拒绝写入：{rel} 在你读到它之后已被改过（期望 {}，当前 {}）。\
             这通常是另一个会话/另一个 agent 并行改了同一文件。请重新 read_file 拿最新内容，\
             把本次改动在新版本上重做一遍；本次未落盘，磁盘内容保持原样。",
            short(&exp),
            short(&actual_str)
        ),
    )
    .with_detail(format!(
        r#"{{"rel":"{}","expected":"{}","actual":"{}"}}"#,
        rel.replace('"', "'"),
        exp,
        actual_str
    )))
}

/// 落盘前的统一入口：CAS 校验 + 返回「写之前的 sha」（给台账用）。
///
/// 校验不通过直接返回 `STALE_WRITE`，调用方 `?` 抛回前端，磁盘不动。
pub fn guard_write(
    target: &Path,
    rel: &str,
    expect_shas: &Option<Vec<PathSha>>,
) -> Result<Option<String>, AppError> {
    let exp = expect_for(rel, expect_shas);
    check(target, rel, exp.as_deref())?;
    Ok(sha_of_file(target))
}

/// 落盘之后记账（失败不阻断）。
pub fn log_write(root: &Path, tool: &str, rel: &str, before: &Option<String>, target: &Path) {
    let after = sha_of_file(target).unwrap_or_else(|| "unknown".to_string());
    append_rev_log(root, tool, rel, before.as_deref(), &after);
}

fn rev_log_path(root: &Path) -> std::path::PathBuf {
    root.join(".wte").join("rev_log.jsonl")
}

/// 当前项目写入版本号（= 台账行数）。读不到按 0。
pub fn current_rev(root: &Path) -> u64 {
    let raw = match std::fs::read_to_string(rev_log_path(root)) {
        Ok(s) => s,
        Err(_) => return 0,
    };
    raw.lines().filter(|l| !l.trim().is_empty()).count() as u64
}

/// 追加一条写入台账。写失败绝不阻断主流程（台账是旁路，不是命门）。
pub fn append_rev_log(root: &Path, tool: &str, rel: &str, before: Option<&str>, after: &str) {
    let path = rev_log_path(root);
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    // 台账轮转：超过 2000 行只留最后 500 行，避免长项目把日志滚成几十兆
    let existing = std::fs::read_to_string(&path).unwrap_or_default();
    let mut lines: Vec<&str> = existing.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.len() > 2000 {
        lines = lines.split_off(lines.len() - 500);
    }
    let mut body = lines.join("\n");
    if !body.is_empty() {
        body.push('\n');
    }
    let rev = lines.len() as u64 + 1;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let entry = serde_json::json!({
        "rev": rev,
        "ts": ts,
        "tool": tool,
        "path": norm(rel),
        "before": before.unwrap_or("absent"),
        "after": after,
    });
    body.push_str(&entry.to_string());
    body.push('\n');
    let _ = std::fs::write(&path, body);
}

/// 导出快照清单：把当前 rev 与各文件 sha 记成一份可核对的清单。
/// 导出/发布时调用，落 `<root>/.wte/snapshots/rev-<n>.json`，与产物一起留档。
pub fn write_snapshot_manifest(root: &Path, files: &[String], tag: &str) -> Option<String> {
    let rev = current_rev(root);
    let mut rows = Vec::new();
    for rel in files {
        let p = root.join(rel);
        if let Some(sha) = sha_of_file(&p) {
            rows.push(serde_json::json!({ "path": norm(rel), "sha": sha }));
        }
    }
    let dir = root.join(".wte").join("snapshots");
    let _ = std::fs::create_dir_all(&dir);
    let name = format!("{tag}-rev{rev}.json");
    let path = dir.join(&name);
    let body = serde_json::json!({
        "rev": rev,
        "tag": tag,
        "ts": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
        "files": rows,
    });
    std::fs::write(&path, serde_json::to_string_pretty(&body).ok()?).ok()?;
    Some(path.to_string_lossy().to_string())
}

/// 项目写入版本总览（前端/排查用）：当前 rev + 最近几条写入台账。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionInfo {
    /// 当前写入版本号（= 台账行数，0 表示该项目还没有写过）
    pub rev: u64,
    /// 台账文件绝对路径（不存在也为该路径）
    pub log_path: String,
    /// 最近 N 条台账（原样 JSON，最新在后）
    pub recent: Vec<serde_json::Value>,
}

/// project_revision({ root }) -> { rev, logPath, recent }
///
/// 只读查询：给「这次导出/发布对应哪个写入版本」和事故复盘用。
#[tauri::command]
pub async fn project_revision(root: String) -> Result<RevisionInfo, AppError> {
    let root_path = crate::security::validate_project_root(&root)?;
    let log = rev_log_path(&root_path);
    let rev = current_rev(&root_path);
    let recent = std::fs::read_to_string(&log)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .rev()
        .take(5)
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    Ok(RevisionInfo {
        rev,
        log_path: log.to_string_lossy().to_string(),
        recent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wte_rev_{}_{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 不传期望值 → 放行（向后兼容，老调用方行为不变）
    #[test]
    fn no_expect_passes() {
        let dir = tmp("noexpect");
        let f = dir.join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        assert!(check(&f, "a.txt", None).is_ok());
    }

    /// 期望值与磁盘一致 → 放行
    #[test]
    fn matching_expect_passes() {
        let dir = tmp("match");
        let f = dir.join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        let sha = sha_of_file(&f).unwrap();
        assert!(check(&f, "a.txt", Some(&sha)).is_ok());
    }

    /// 读到 v1、磁盘已变 v2 → 拒绝（这正是并行会话冲掉改动的场景）
    #[test]
    fn stale_expect_is_rejected() {
        let dir = tmp("stale");
        let f = dir.join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        let stale = sha_of_file(&f).unwrap();
        std::fs::write(&f, "v2").unwrap();
        let err = check(&f, "a.txt", Some(&stale)).unwrap_err();
        assert_eq!(err.code, "STALE_WRITE");
        assert!(err.detail.unwrap().contains("\"actual\""));
    }

    /// 期望 absent 的文件后来被别人创建 → 拒绝（不能覆盖别人的新文件）
    #[test]
    fn expected_absent_but_file_exists_is_rejected() {
        let dir = tmp("absent");
        let f = dir.join("a.txt");
        assert!(check(&f, "a.txt", Some("absent")).is_ok());
        std::fs::write(&f, "someone else").unwrap();
        assert_eq!(
            check(&f, "a.txt", Some("absent")).unwrap_err().code,
            "STALE_WRITE"
        );
    }

    /// 期望值大小写/空白不敏感；键写成只留文件名也能匹配
    #[test]
    fn expect_lookup_accepts_tail_name() {
        let list = Some(vec![PathSha {
            path: "src/a.cpp".into(),
            sha: " ABCDEF ".into(),
        }]);
        assert_eq!(expect_for("src/a.cpp", &list).as_deref(), Some("abcdef"));
        assert_eq!(expect_for("a.cpp", &list).as_deref(), Some("abcdef"));
        assert_eq!(expect_for("b.cpp", &list), None);
    }

    /// 台账：rev 单调递增，读回条数一致
    #[test]
    fn rev_log_counts_up() {
        let dir = tmp("revlog");
        append_rev_log(&dir, "write_text", "a.txt", None, "sha1");
        append_rev_log(&dir, "write_text", "a.txt", Some("sha1"), "sha2");
        assert_eq!(current_rev(&dir), 2);
        let raw = std::fs::read_to_string(rev_log_path(&dir)).unwrap();
        let last: serde_json::Value = serde_json::from_str(raw.lines().last().unwrap()).unwrap();
        assert_eq!(last["rev"], 2);
        assert_eq!(last["before"], "sha1");
        assert_eq!(last["after"], "sha2");
    }

    /// 快照清单落盘且带 rev 与各文件 sha
    #[test]
    fn snapshot_manifest_has_rev_and_shas() {
        let dir = tmp("snap");
        std::fs::write(dir.join("a.txt"), "v1").unwrap();
        let p = write_snapshot_manifest(&dir, &["a.txt".to_string()], "export").unwrap();
        let body: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
        assert_eq!(body["rev"], 0);
        assert_eq!(body["files"][0]["path"], "a.txt");
    }
}
