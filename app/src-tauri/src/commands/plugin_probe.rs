//! G13 插件冒烟自检：安装完成后不再只显示「已装」，而是给出「可用 / 待修」的确定结论。
//!
//! 检查项（全部确定性、不联网、不拉起插件进程）：
//!   ① 清单可解析（plugin.json 存在且字段合法）；
//!   ② 入口合法且真实存在（runtime 需要入口时）；
//!   ③ 运行时可用（node 走托管 Node / PATH；deno / bun 走 PATH；exe 要求可执行文件存在；
//!      builtin / none / api 由宿主或纯配置承载，视为可用）；
//!   ④ 声明了方法但运行时不可执行（runtime=none 却声明 methods）→ 待修。
//!
//! 输出 state：ok（可用）/ needs_fix（待修）/ unknown（找不到插件）。

use crate::error::AppError;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginCheck {
    /// 检查项名称（manifest / entry / runtime / methods）
    pub name: String,
    pub ok: bool,
    /// 失败原因或通过说明
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginProbe {
    pub id: String,
    /// ok | needs_fix | unknown
    pub state: String,
    pub checks: Vec<PluginCheck>,
    /// 一句话结论
    pub reason: String,
}

fn check(name: &str, ok: bool, detail: impl Into<String>) -> PluginCheck {
    PluginCheck {
        name: name.to_string(),
        ok,
        detail: detail.into(),
    }
}

/// 极简 PATH 查找（只认真实存在的本地目录，跳过 UNC 网络路径）。
fn which_in_path(bin: &str) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        format!("{bin}.exe")
    } else {
        bin.to_string()
    };
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let s = dir.to_string_lossy();
        if s.starts_with("\\\\") || !dir.is_dir() {
            continue;
        }
        let candidate = dir.join(&name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// 运行时是否可用：Some(true/false)；None 表示该 runtime 不需要外部可执行文件。
fn runtime_available(runtime: &str) -> Option<bool> {
    match runtime {
        "node" => {
            Some(crate::toolchain::preferred_node().is_some() || which_in_path("node").is_some())
        }
        "deno" => Some(which_in_path("deno").is_some()),
        "bun" => Some(which_in_path("bun").is_some()),
        "exe" => Some(true), // exe 的实际可执行性由 entry 检查覆盖
        _ => None,           // builtin / none / api / 空：宿主或纯配置承载
    }
}

/// 探测单个插件目录（纯文件检查，不执行插件）。
pub fn probe_plugin_dir(dir: &Path) -> PluginProbe {
    let fallback_id = dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "unknown".to_string());
    let manifest_path = dir.join("plugin.json");
    let raw = match std::fs::read_to_string(&manifest_path) {
        Ok(raw) => raw,
        Err(e) => {
            return PluginProbe {
                id: fallback_id,
                state: "needs_fix".to_string(),
                checks: vec![check(
                    "manifest",
                    false,
                    format!("plugin.json 读取失败：{e}"),
                )],
                reason: "插件清单缺失，无法加载".to_string(),
            };
        }
    };
    let info: crate::commands::plugins::PluginInfo = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            return PluginProbe {
                id: fallback_id,
                state: "needs_fix".to_string(),
                checks: vec![check(
                    "manifest",
                    false,
                    format!("plugin.json 解析失败：{e}"),
                )],
                reason: "插件清单解析失败，无法加载".to_string(),
            };
        }
    };

    let mut checks = vec![check("manifest", true, "plugin.json 可解析")];
    let runtime = info.runtime.trim().to_string();
    let entry = info.entry.trim().to_string();
    let needs_entry =
        !runtime.is_empty() && runtime != "builtin" && runtime != "none" && runtime != "api";

    // ① 入口：需要可执行入口的运行时必须声明且真实存在。
    if needs_entry {
        if entry.is_empty() {
            checks.push(check(
                "entry",
                false,
                "runtime 需要入口文件，但 manifest 未声明 entry",
            ));
        } else if let Err(e) = crate::plugin_runtime::validate_entry_rel(&entry) {
            checks.push(check("entry", false, format!("entry 非法：{}", e.message)));
        } else {
            let p = dir.join(&entry);
            checks.push(check(
                "entry",
                p.is_file(),
                if p.is_file() {
                    format!("入口存在：{entry}")
                } else {
                    format!("入口文件不存在：{entry}")
                },
            ));
        }
    } else {
        checks.push(check("entry", true, "该运行时不需要可执行入口"));
    }

    // ② 运行时可用性
    match runtime_available(&runtime) {
        Some(ok) => checks.push(check(
            "runtime",
            ok,
            if ok {
                format!("运行时 {runtime} 可用")
            } else {
                format!("找不到运行时 {runtime}（请先在环境中心安装）")
            },
        )),
        None => checks.push(check(
            "runtime",
            true,
            if runtime.is_empty() {
                "未声明 runtime（视为纯配置包）".to_string()
            } else {
                format!("运行时 {runtime} 由宿主承载")
            },
        )),
    }

    // ③ 方法声明与运行时一致性：纯配置包声明了 RPC 方法等于「装了但调不动」。
    if !info.methods.is_empty() && (runtime == "none" || runtime.is_empty()) {
        checks.push(check(
            "methods",
            false,
            format!(
                "声明了 {} 个方法，但 runtime={} 不可执行",
                info.methods.len(),
                if runtime.is_empty() { "none" } else { &runtime }
            ),
        ));
    } else {
        checks.push(check(
            "methods",
            true,
            if info.methods.is_empty() {
                "未声明 RPC 方法".to_string()
            } else {
                format!("声明 {} 个方法", info.methods.len())
            },
        ));
    }

    let failed: Vec<&PluginCheck> = checks.iter().filter(|c| !c.ok).collect();
    let state = if failed.is_empty() { "ok" } else { "needs_fix" };
    let reason = if failed.is_empty() {
        "自检通过，插件可用".to_string()
    } else {
        failed
            .iter()
            .map(|c| c.detail.clone())
            .collect::<Vec<_>>()
            .join("；")
    };
    PluginProbe {
        id: info.id,
        state: state.to_string(),
        checks,
        reason,
    }
}

/// probe_plugin(id) -> PluginProbe
#[tauri::command]
pub fn probe_plugin(id: String) -> Result<PluginProbe, AppError> {
    let base = crate::commands::plugins::plugins_dir();
    let dir = crate::commands::plugins::find_plugin_dir(&base, &id)
        .ok_or_else(|| AppError::new("PLUGIN_NOT_FOUND", format!("未找到插件：{id}")))?;
    Ok(probe_plugin_dir(&dir))
}

/// probe_all_plugins() -> 每个已装插件的自检结论（跳过隐藏目录 / 非插件目录）。
#[tauri::command]
pub fn probe_all_plugins() -> Result<Vec<PluginProbe>, AppError> {
    let base = crate::commands::plugins::plugins_dir();
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(&base) {
        Ok(e) => e,
        Err(_) => return Ok(out), // plugins/ 不存在 = 没有已装插件
    };
    for e in entries.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let name = p
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.starts_with('.') || !p.join("plugin.json").is_file() {
            continue;
        }
        out.push(probe_plugin_dir(&p));
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "wte_plugin_probe_{}_{}_{}",
            tag,
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_manifest(dir: &Path, manifest: &str) {
        std::fs::write(dir.join("plugin.json"), manifest).unwrap();
    }

    #[test]
    fn builtin_plugin_is_ok() {
        let dir = tmp_dir("builtin");
        write_manifest(
            &dir,
            r#"{"id":"p1","name":"内置","runtime":"builtin","entry":"index.mjs","methods":["chat"]}"#,
        );
        let r = probe_plugin_dir(&dir);
        assert_eq!(r.state, "ok", "{}", r.reason);
        assert_eq!(r.id, "p1");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_entry_needs_fix() {
        let dir = tmp_dir("noentry");
        write_manifest(
            &dir,
            r#"{"id":"p2","name":"缺入口","runtime":"exe","entry":"tool.exe"}"#,
        );
        let r = probe_plugin_dir(&dir);
        assert_eq!(r.state, "needs_fix");
        assert!(r.reason.contains("入口文件不存在"), "{}", r.reason);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn existing_entry_is_ok() {
        let dir = tmp_dir("entry");
        write_manifest(
            &dir,
            r#"{"id":"p3","name":"有入口","runtime":"exe","entry":"tool.exe"}"#,
        );
        std::fs::write(dir.join("tool.exe"), b"MZ").unwrap();
        let r = probe_plugin_dir(&dir);
        assert_eq!(r.state, "ok", "{}", r.reason);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bad_manifest_needs_fix() {
        let dir = tmp_dir("bad");
        write_manifest(&dir, "{not json");
        let r = probe_plugin_dir(&dir);
        assert_eq!(r.state, "needs_fix");
        assert!(r.reason.contains("解析失败"), "{}", r.reason);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_package_with_methods_needs_fix() {
        let dir = tmp_dir("none");
        write_manifest(
            &dir,
            r#"{"id":"p4","name":"纯配置","runtime":"none","entry":"prompt.md","methods":["run"]}"#,
        );
        let r = probe_plugin_dir(&dir);
        assert_eq!(r.state, "needs_fix");
        assert!(r.reason.contains("不可执行"), "{}", r.reason);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_manifest_reports_failure() {
        let dir = tmp_dir("empty");
        let r = probe_plugin_dir(&dir);
        assert_eq!(r.state, "needs_fix");
        assert!(r.reason.contains("清单缺失"), "{}", r.reason);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
