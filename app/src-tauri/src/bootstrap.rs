//! 平台自举修复闭环：捕获报错 → AI 生成补丁 → 备份 .bak → 写入源码 → 重新打包 → 失败回滚。
//!
//! 安全基线：
//! - 所有补丁路径必须落在用户绑定的源码根目录内（禁绝对路径 / `..` 越界）；
//! - 写入前先把原文件备份为 `<file>.bak`，编译失败可用 `bootstrap_rollback` 还原；
//! - 配置只存本机 %APPDATA%/WebToExeLhm/bootstrap.json，不进日志、不上遥测。
//!
//! 注意：项目侧 `write_code` 只允许写 `<root>/src/`，无法补丁平台自身的
//! `src-tauri/src/...`；故自举写入走本模块独立的受限写入器。

use crate::error::AppError;
use crate::security;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// 开发者自举配置（设置页「开发者自举模式」卡片）
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct BootstrapConfig {
    /// 是否开启开发者自举模式
    pub enabled: bool,
    /// 绑定的平台源码根目录（通常指向 .../WebUI编译器/app）
    pub source_root: String,
}

fn config_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("bootstrap.json")
}

/// 读取配置；文件缺失/损坏时返回空配置（未开启状态由前端拦截提示）。
pub fn load_config() -> BootstrapConfig {
    let Ok(raw) = std::fs::read_to_string(config_path()) else {
        return BootstrapConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

/// 校验并落盘配置。源码根非空时必须是存在的目录。
fn save_config(mut cfg: BootstrapConfig) -> Result<BootstrapConfig, AppError> {
    cfg.source_root = cfg.source_root.trim().to_string();
    if !cfg.source_root.is_empty() {
        // 复用项目根校验：存在 + 是目录 + 规范化（剥离 Windows \\?\ 前缀）
        let validated = security::validate_project_root(&cfg.source_root)?;
        cfg.source_root = validated.to_string_lossy().to_string();
    }
    let path = config_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let body = serde_json::to_string_pretty(&cfg)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&path, body).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(cfg)
}

#[tauri::command]
pub fn get_bootstrap_config() -> BootstrapConfig {
    load_config()
}

#[tauri::command]
pub fn save_bootstrap_config(config: BootstrapConfig) -> Result<BootstrapConfig, AppError> {
    save_config(config)
}

/// 校验绑定源码根，返回规范化绝对路径。
fn validate_root(root: &str) -> Result<PathBuf, AppError> {
    if root.trim().is_empty() {
        return Err(AppError::new(
            "BOOTSTRAP_NO_SOURCE",
            "尚未绑定源码目录，请在设置页「开发者自举模式」中绑定",
        ));
    }
    security::validate_project_root(root)
}

/// 把相对路径安全地解析到源码根内：禁绝对路径、禁 `..` 越界。
fn resolve_inside(root: &Path, rel: &str) -> Result<PathBuf, AppError> {
    let rel = rel.trim().replace('\\', "/");
    if rel.is_empty() {
        return Err(AppError::new("BOOTSTRAP_PATH_INVALID", "补丁路径不能为空"));
    }
    if rel.starts_with('/') || rel.contains(':') {
        return Err(AppError::new(
            "BOOTSTRAP_PATH_INVALID",
            "补丁路径必须是相对源码根的相对路径（禁止绝对路径）",
        ));
    }
    if rel.split('/').any(|c| c == "..") {
        return Err(AppError::new(
            "BOOTSTRAP_PATH_INVALID",
            "补丁路径禁止包含 .. （防止越出源码根）",
        ));
    }
    security::normalize_inside(root, &rel)
}

/// 单个补丁：相对源码根的文件路径 + 完整新内容。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResult {
    /// 成功写入的相对路径
    pub applied: Vec<String>,
    /// 已生成 .bak 备份的相对路径（原文件存在时才有）
    pub backups: Vec<String>,
}

fn bak_path(target: &Path) -> PathBuf {
    PathBuf::from(format!("{}.bak", target.to_string_lossy()))
}

/// 安全打补丁：先校验全部路径，再逐个备份原文件为 .bak 并写入新内容。
/// 任一路径非法则整体不写（避免半应用）；写入失败返回错误，前端据此回滚已备份项。
#[tauri::command]
pub fn bootstrap_apply_patches(root: String, patches: Vec<Patch>) -> Result<ApplyResult, AppError> {
    let root_path = validate_root(&root)?;
    if patches.is_empty() {
        return Err(AppError::new("BOOTSTRAP_NO_PATCH", "没有可应用的补丁"));
    }
    // 第一遍：先把所有路径解析校验通过，杜绝写一半才发现非法路径
    let mut resolved: Vec<(PathBuf, &Patch)> = Vec::with_capacity(patches.len());
    for p in &patches {
        let target = resolve_inside(&root_path, &p.path)?;
        resolved.push((target, p));
    }
    let mut applied = Vec::new();
    let mut backups = Vec::new();
    for (target, p) in resolved {
        if target.exists() {
            let bak = bak_path(&target);
            std::fs::copy(&target, &bak)
                .map_err(|e| AppError::internal().with_detail(format!("备份失败 {}: {e}", p.path)))?;
            backups.push(p.path.clone());
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        std::fs::write(&target, &p.content)
            .map_err(|e| AppError::internal().with_detail(format!("写入失败 {}: {e}", p.path)))?;
        applied.push(p.path.clone());
    }
    Ok(ApplyResult { applied, backups })
}

/// 回滚：用 .bak 还原指定文件，还原后删除 .bak。返回成功还原的相对路径。
#[tauri::command]
pub fn bootstrap_rollback(root: String, paths: Vec<String>) -> Result<Vec<String>, AppError> {
    let root_path = validate_root(&root)?;
    let mut restored = Vec::new();
    for rel in paths {
        let target = resolve_inside(&root_path, &rel)?;
        let bak = bak_path(&target);
        if !bak.exists() {
            continue; // 无备份（可能是新增文件）：跳过
        }
        std::fs::copy(&bak, &target)
            .map_err(|e| AppError::internal().with_detail(format!("回滚失败 {rel}: {e}")))?;
        let _ = std::fs::remove_file(&bak);
        restored.push(rel);
    }
    Ok(restored)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFile {
    pub path: String,
    pub content: String,
}

/// 安全读取源码片段（供 AI 上下文）：只读源码根内的文件，单文件上限 256 KB。
#[tauri::command]
pub fn bootstrap_read_files(root: String, paths: Vec<String>) -> Result<Vec<SourceFile>, AppError> {
    let root_path = validate_root(&root)?;
    let mut out = Vec::new();
    for rel in paths {
        let target = resolve_inside(&root_path, &rel)?;
        if !target.is_file() {
            continue;
        }
        let meta = std::fs::metadata(&target)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        if meta.len() > 256 * 1024 {
            continue; // 超大文件不进 Prompt，避免撑爆上下文
        }
        let Ok(content) = std::fs::read_to_string(&target) else {
            continue; // 二进制等非 UTF-8 文件跳过
        };
        out.push(SourceFile { path: rel, content });
    }
    Ok(out)
}

const BOOTSTRAP_SYSTEM: &str = "你是 WebToExeLhm 平台（Tauri 2 + Vue 3 + Rust）的资深维护工程师。\
用户会给你平台的报错日志和相关源码，请分析根因并给出修复。\
输出要求：1) 先用一两句话说明根因；2) 每个需要修改的文件输出一个完整代码块，\
用 ```rust 或 ```ts 包裹，并在代码块第一行用 `// filename=相对源码根的路径` 注明文件名\
（例如 // filename=src-tauri/src/commands/ingest.rs）；3) 代码块必须是该文件的完整新内容，\
可直接替换原文件；4) 不要输出无关文件，不要省略代码。";

/// 挑选可用的副大脑配置：优先 API 兜底，其次主网关，最后内置免费池（免配置）。
/// `pub(crate)`：自进化自动回路（`evolve::agent`）复用同一套选模逻辑。
pub(crate) fn pick_brain_config() -> crate::brain::BrainConfig {
    use crate::brain::{BrainConfig, FREE_POOL_MARKER};
    let saved = crate::brain::load_config();
    let fb = &saved.api_fallback;
    if fb.enabled && !fb.base_url.trim().is_empty() && !fb.model.trim().is_empty() {
        return BrainConfig {
            enabled: true,
            engine: "api".to_string(),
            base_url: fb.base_url.clone(),
            model: fb.model.clone(),
            api_key: fb.api_key.clone(),
            timeout_ms: fb.timeout_ms.clamp(5_000, 180_000),
            ..Default::default()
        };
    }
    if saved.enabled && !saved.base_url.trim().is_empty() && !saved.model.trim().is_empty() {
        let mut c = saved.clone();
        c.engine = "api".to_string();
        return c;
    }
    // 免 Key 免配置兜底：chat() 命中 free-pool 走内置免费池降级链路
    BrainConfig {
        enabled: true,
        model: FREE_POOL_MARKER.to_string(),
        timeout_ms: 60_000,
        ..Default::default()
    }
}

/// 把修复 Prompt 发给副大脑，返回原始 Markdown 文本（含 ```rust/ts 文件名 代码块）。
/// 与 generate_via_api 不同：不做 C++ 提取，保留多文件围栏供前端解析。
#[tauri::command]
pub async fn bootstrap_ask_ai(prompt: String) -> Result<String, AppError> {
    if prompt.trim().is_empty() {
        return Err(AppError::new("BOOTSTRAP_EMPTY_PROMPT", "Prompt 为空"));
    }
    let cfg = pick_brain_config();
    crate::brain::chat(&cfg, BOOTSTRAP_SYSTEM, &prompt, crate::brain::MAX_TOKENS_GENERATION).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    /// 在 PATH 里找 g++（Windows 补 .exe）。
    fn find_gpp() -> Option<PathBuf> {
        let exe = if cfg!(windows) { "g++.exe" } else { "g++" };
        let path = std::env::var("PATH").ok()?;
        for dir in std::env::split_paths(&path) {
            let cand = dir.join(exe);
            if cand.is_file() {
                return Some(cand);
            }
        }
        // 常见 MinGW 兜底
        for p in [
            r"C:\Qt\Tools\mingw1120_64\bin\g++.exe",
            r"C:\msys64\mingw64\bin\g++.exe",
            r"C:\mingw64\bin\g++.exe",
        ] {
            let b = PathBuf::from(p);
            if b.is_file() {
                return Some(b);
            }
        }
        None
    }

    /// E2E 自举修复闭环：真实编译失败 → bootstrap_read_files 读源码 →
    /// bootstrap_apply_patches 应用补丁（含 .bak 备份）→ 重编译成功 →
    /// bootstrap_rollback 还原。验证「编译失败 → 自举修复 → 重新打包」全链路。
    #[test]
    fn bootstrap_fix_compile_failure_e2e() {
        let Some(gpp) = find_gpp() else {
            eprintln!("[SKIP] 无 g++，跳过自举修复 E2E");
            return;
        };
        let root = std::env::temp_dir().join(format!("wte-bootstrap-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("src")).expect("创建项目 src 失败");

        // 1) 有编译错误的源码（undefined_var 未声明）
        let broken = "int main() { return undefined_var; }\n";
        std::fs::write(root.join("src/main.cpp"), broken).expect("写错误源码失败");

        let root_str = root.to_string_lossy().to_string();
        let mut path_env: Vec<PathBuf> = vec![gpp.parent().unwrap().to_path_buf()];
        if let Ok(p) = std::env::var("PATH") {
            path_env.extend(std::env::split_paths(&p));
        }
        let path_env = std::env::join_paths(path_env).unwrap_or_default();

        let compile = |src: &PathBuf, out: &PathBuf| -> (bool, String) {
            let o = Command::new(&gpp)
                .env("PATH", &path_env)
                .args(["-std=c++17", "-o"])
                .arg(out.to_string_lossy().to_string())
                .arg(src.to_string_lossy().to_string())
                .output();
            match o {
                Ok(o) => (o.status.success(), String::from_utf8_lossy(&o.stderr).to_string()),
                Err(e) => (false, e.to_string()),
            }
        };

        // 2) 首次编译：必须失败
        let out_exe = root.join("a.exe");
        let (ok1, err1) = compile(&root.join("src/main.cpp"), &out_exe);
        assert!(!ok1, "坏源码首次编译应失败，stderr：{err1}");
        assert!(err1.contains("error") || err1.contains("undefined"), "应报编译错误：{err1}");
        eprintln!("[bootstrap-e2e] ✅ 坏源码编译失败（符合预期）：{}", err1.lines().next().unwrap_or(""));

        // 3) bootstrap_read_files 读源码
        let files = bootstrap_read_files(root_str.clone(), vec!["src/main.cpp".into()]).unwrap();
        assert_eq!(files.len(), 1, "应读到 1 个源文件");
        assert!(files[0].content.contains("undefined_var"), "应读到坏源码");
        eprintln!("[bootstrap-e2e] ✅ bootstrap_read_files 读到源码（{} B）", files[0].content.len());

        // 4) 自举补丁：修复为合法源码
        let fixed = "int main() { return 0; }\n";
        let apply = bootstrap_apply_patches(
            root_str.clone(),
            vec![Patch { path: "src/main.cpp".into(), content: fixed.into() }],
        )
        .expect("apply_patches 应成功");
        assert!(apply.applied.contains(&"src/main.cpp".to_string()), "应记录应用的文件");
        assert!(apply.backups.contains(&"src/main.cpp".to_string()), "应生成 .bak 备份");
        // 备份内容应是坏源码
        let bak = std::fs::read_to_string(root.join("src/main.cpp.bak")).unwrap();
        assert!(bak.contains("undefined_var"), "备份应保留坏源码");
        eprintln!("[bootstrap-e2e] ✅ bootstrap_apply_patches 应用补丁 + 生成 .bak 备份");

        // 5) 重编译：必须成功
        let (ok2, err2) = compile(&root.join("src/main.cpp"), &out_exe);
        assert!(ok2, "修复后重编译应成功，stderr：{err2}");
        assert!(out_exe.is_file(), "应产出 exe");
        eprintln!("[bootstrap-e2e] ✅ 修复后重编译成功，产出 {}", out_exe.display());

        // 6) bootstrap_rollback 还原（可选：验证失败回滚）
        let roll = bootstrap_rollback(root_str.clone(), vec!["src/main.cpp".into()]).unwrap();
        assert!(roll.iter().any(|p| p == "src/main.cpp"), "应回滚 src/main.cpp");
        let restored = std::fs::read_to_string(root.join("src/main.cpp")).unwrap();
        assert!(restored.contains("undefined_var"), "回滚应还原坏源码");
        eprintln!("[bootstrap-e2e] ✅ bootstrap_rollback 回滚还原成功");

        std::fs::remove_dir_all(&root).ok();
    }
}