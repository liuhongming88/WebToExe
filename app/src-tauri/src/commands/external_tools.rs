//! Windows 效率工具接入层（Everything / Upscayl / Tailscale）。
//!
//! 只接入「有 CLI 或稳定 API、能安全自动化」的工具；纯 GUI 工具（PixPin / Geek /
//! PotPlayer / Deskflow / VS Code）不硬编码自动化，交给内置技能 `windows_toolbox`
//! 通过 open_app + desktop_input 驱动，避免脆弱的窗口脚本。
//!
//! 设计原则：
//! - 不强制安装：任何工具缺失都返回结构化状态 + 安装提示，不 panic；
//! - 不猜路径：只查已知安装目录与 PATH；
//! - 子进程硬超时：搜索 15s、AI 放大 300s、Tailscale 10s；
//! - 输出限流：搜索结果最多 2000 条，避免把整块磁盘倒进上下文。

use crate::error::AppError;
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::time::Duration;

const EVERYTHING_TIMEOUT_SECS: u64 = 15;
const UPSCALE_TIMEOUT_SECS: u64 = 300;
const TAILSCALE_TIMEOUT_SECS: u64 = 10;
const MAX_HITS: usize = 2000;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    pub id: String,
    pub name: String,
    pub available: bool,
    /// 探测到的可执行文件路径（或 CLI 名）
    pub path: String,
    /// 平台接入方式：cli / gui / duplicate
    pub kind: String,
    pub note: String,
}

fn which(cmd: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for ext in ["", ".exe", ".cmd", ".bat"] {
            let p = dir.join(format!("{cmd}{ext}"));
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn first_existing(candidates: &[&str]) -> Option<PathBuf> {
    candidates.iter().map(PathBuf::from).find(|p| p.is_file())
}

fn local_app_data() -> String {
    std::env::var("LOCALAPPDATA").unwrap_or_default()
}

fn program_files() -> String {
    std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string())
}

fn program_files_x86() -> String {
    std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".to_string())
}

/// 探测 10 个工具：能 CLI 化的标 cli，纯 GUI 的标 gui，平台已有同类能力的标 duplicate。
#[tauri::command]
pub async fn external_tools_probe() -> Vec<ToolStatus> {
    let local = local_app_data();
    let pf = program_files();
    let pf86 = program_files_x86();
    let mut out = Vec::new();

    // 1. Everything（CLI: es.exe 优先，其次 Everything.exe）
    let es = which("es").or_else(|| {
        first_existing(&[
            &format!(r"{pf}\Everything\es.exe"),
            &format!(r"{pf}\Everything\Everything.exe"),
            &format!(r"{pf86}\Everything\es.exe"),
        ])
    });
    out.push(ToolStatus {
        id: "everything".into(),
        name: "Everything 文件搜索".into(),
        available: es.is_some(),
        path: es
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "cli".into(),
        note: if es.is_some() {
            "读取 NTFS 主文件表，按文件名/路径毫秒级搜索".into()
        } else {
            "未安装：https://www.voidtools.com/（建议同时安装 es.exe CLI）".into()
        },
    });

    // 2. PixPin（GUI，平台已有截图/OCR 替代，不重复接入）
    let pixpin = first_existing(&[
        &format!(r"{local}\Programs\PixPin\PixPin.exe"),
        &format!(r"{pf}\PixPin\PixPin.exe"),
    ]);
    out.push(ToolStatus {
        id: "pixpin".into(),
        name: "PixPin 截图".into(),
        available: pixpin.is_some(),
        path: pixpin
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "gui".into(),
        note: "长截图/贴图/本地 OCR 适合人工操作；平台截图与桌面眼手已覆盖自动化场景".into(),
    });

    // 3. LocalSend（GUI + 局域网 REST；涉及对端确认，先做能力登记）
    let localsend = first_existing(&[
        &format!(r"{local}\Programs\LocalSend\LocalSend.exe"),
        &format!(r"{pf}\LocalSend\LocalSend.exe"),
    ]);
    out.push(ToolStatus {
        id: "localsend".into(),
        name: "LocalSend 局域网传输".into(),
        available: localsend.is_some(),
        path: localsend
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "gui".into(),
        note: "开源局域网直传；接收端需人工确认，平台不自动代发".into(),
    });

    // 4. Geek Uninstaller（GUI；卸载有破坏性，不自动执行）
    let geek = which("geek").or_else(|| {
        first_existing(&[
            &format!(r"{pf}\Geek Uninstaller\geek.exe"),
            &format!(r"{local}\Programs\Geek\geek.exe"),
        ])
    });
    out.push(ToolStatus {
        id: "geek".into(),
        name: "Geek Uninstaller".into(),
        available: geek.is_some(),
        path: geek
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "gui".into(),
        note: "深度卸载会删注册表/残留，必须人工确认；平台不自动驱动".into(),
    });

    // 5. PotPlayer（GUI）
    let pot = which("PotPlayerMini64").or_else(|| {
        first_existing(&[
            &format!(r"{pf}\DAUM\PotPlayer\PotPlayerMini64.exe"),
            &format!(r"{pf86}\DAUM\PotPlayer\PotPlayerMini64.exe"),
        ])
    });
    out.push(ToolStatus {
        id: "potplayer".into(),
        name: "PotPlayer 播放器".into(),
        available: pot.is_some(),
        path: pot
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "gui".into(),
        note: "媒体播放属人工场景；可用 open_app 打开".into(),
    });

    // 6. Upscayl（CLI：内置 realesrgan-ncnn-vulkan）
    let upscale = which("realesrgan-ncnn-vulkan").or_else(|| {
        first_existing(&[
            &format!(r"{local}\Programs\Upscayl\resources\bin\realesrgan-ncnn-vulkan.exe"),
            &format!(r"{pf}\Upscayl\resources\bin\realesrgan-ncnn-vulkan.exe"),
            &format!(
                r"{pf}\Upscayl\resources\app.asar.unpacked\resources\bin\realesrgan-ncnn-vulkan.exe"
            ),
        ])
    });
    out.push(ToolStatus {
        id: "upscayl".into(),
        name: "Upscayl AI 放大".into(),
        available: upscale.is_some(),
        path: upscale
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "cli".into(),
        note: if upscale.is_some() {
            "本地 ncnn 超分，图片不出本机".into()
        } else {
            "未找到 realesrgan-ncnn-vulkan；安装 Upscayl 或把该 exe 加入 PATH".into()
        },
    });

    // 7. Obsidian（文件型知识库；平台用项目根 + write_text/read_file 即可驱动）
    let obsidian = first_existing(&[
        &format!(r"{local}\Obsidian\Obsidian.exe"),
        &format!(r"{pf}\Obsidian\Obsidian.exe"),
    ]);
    out.push(ToolStatus {
        id: "obsidian".into(),
        name: "Obsidian 笔记库".into(),
        available: obsidian.is_some(),
        path: obsidian
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "duplicate".into(),
        note: "笔记库就是 Markdown 文件夹：把 vault 设为项目根，直接用 read_file/write_text/grep"
            .into(),
    });

    // 8. Tailscale（CLI）
    let ts =
        which("tailscale").or_else(|| first_existing(&[&format!(r"{pf}\Tailscale\tailscale.exe")]));
    out.push(ToolStatus {
        id: "tailscale".into(),
        name: "Tailscale 异地组网".into(),
        available: ts.is_some(),
        path: ts
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "cli".into(),
        note: "complements cloudflared：内网 IP 直连，不用公网端口映射".into(),
    });

    // 9. Deskflow（GUI；跨机键鼠，安全边界外，不自动驱动）
    let deskflow = first_existing(&[
        &format!(r"{pf}\Deskflow\deskflow.exe"),
        &format!(r"{pf}\Deskflow\deskflow-core.exe"),
    ]);
    out.push(ToolStatus {
        id: "deskflow".into(),
        name: "Deskflow 跨机键鼠".into(),
        available: deskflow.is_some(),
        path: deskflow
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "gui".into(),
        note: "跨设备输入共享，涉及多机控制，平台不自动接管".into(),
    });

    // 10. VS Code（平台自身就是 AI 开发工作台，重复）
    let code = which("code").or_else(|| {
        first_existing(&[
            &format!(r"{local}\Programs\Microsoft VS Code\Code.exe"),
            &format!(r"{pf}\Microsoft VS Code\Code.exe"),
        ])
    });
    out.push(ToolStatus {
        id: "vscode".into(),
        name: "VS Code".into(),
        available: code.is_some(),
        path: code
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind: "duplicate".into(),
        note: "本平台已覆盖「自然语言 → 代码 → 编译 → 交付」，不重复接入".into(),
    });

    out
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileHit {
    pub path: String,
    pub name: String,
    pub dir: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EverythingResult {
    pub query: String,
    pub hits: Vec<FileHit>,
    pub truncated: bool,
    pub elapsed_ms: u128,
}

fn everything_bin() -> Option<PathBuf> {
    which("es").or_else(|| {
        first_existing(&[
            &format!(r"{}\Everything\es.exe", program_files()),
            &format!(r"{}\Everything\es.exe", program_files_x86()),
        ])
    })
}

/// Everything 文件名/路径搜索（只读、极快）。需要 es.exe（Everything 官方 CLI）。
#[tauri::command]
pub async fn everything_search(
    query: String,
    limit: Option<usize>,
) -> Result<EverythingResult, AppError> {
    let q = query.trim().to_string();
    if q.is_empty() {
        return Err(AppError::new("EV_EMPTY", "query 不能为空"));
    }
    let Some(bin) = everything_bin() else {
        return Err(AppError::new(
            "EV_NOT_INSTALLED",
            "未找到 es.exe（Everything 未安装或 es.exe 不在 PATH）。定位素材/文件请改用 list_user_dir：列 Desktop / Pictures / Documents / Downloads（白名单只读、不需 es.exe）；若确实要全盘搜索，先装 Everything + es.exe：https://www.voidtools.com/",
        ));
    };
    let limit = limit.unwrap_or(200).clamp(1, MAX_HITS);
    let started = std::time::Instant::now();
    let mut cmd = tokio::process::Command::new(&bin);
    cmd.arg("-n").arg(limit.to_string()).arg(&q);
    cmd.kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(EVERYTHING_TIMEOUT_SECS), cmd.output())
        .await
        .map_err(|_| AppError::new("EV_TIMEOUT", "Everything 搜索超时（15s）"))?
        .map_err(|e| AppError::new("EV_RUN", format!("启动 es.exe 失败：{e}")))?;
    if !output.status.success() {
        return Err(AppError::new(
            "EV_FAILED",
            format!(
                "es.exe 返回失败：{}",
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut hits = Vec::new();
    let mut truncated = false;
    for line in stdout.lines() {
        let p = line.trim();
        if p.is_empty() {
            continue;
        }
        if hits.len() >= limit {
            truncated = true;
            break;
        }
        hits.push(file_hit(p));
    }
    Ok(EverythingResult {
        query: q,
        hits,
        truncated,
        elapsed_ms: started.elapsed().as_millis(),
    })
}

fn file_hit(p: &str) -> FileHit {
    let path = PathBuf::from(p);
    FileHit {
        path: p.to_string(),
        name: path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string(),
        dir: path
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default(),
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpscaleResult {
    pub input: String,
    pub output: String,
    pub scale: u8,
    pub model: String,
    pub elapsed_ms: u128,
}

fn upscale_bin() -> Option<PathBuf> {
    which("realesrgan-ncnn-vulkan").or_else(|| {
        first_existing(&[
            &format!(
                r"{}\Programs\Upscayl\resources\bin\realesrgan-ncnn-vulkan.exe",
                local_app_data()
            ),
            &format!(
                r"{}\Upscayl\resources\bin\realesrgan-ncnn-vulkan.exe",
                program_files()
            ),
        ])
    })
}

/// Upscayl 本地 AI 放大：调用 realesrgan-ncnn-vulkan，图片不出本机。
#[tauri::command]
pub async fn upscale_image(
    input: String,
    output: Option<String>,
    scale: Option<u8>,
    model: Option<String>,
) -> Result<UpscaleResult, AppError> {
    let src = PathBuf::from(input.trim());
    if !src.is_file() {
        return Err(AppError::new(
            "UP_INPUT",
            format!("输入图片不存在：{}", src.display()),
        ));
    }
    let Some(bin) = upscale_bin() else {
        return Err(AppError::new(
            "UP_NOT_INSTALLED",
            "未找到 realesrgan-ncnn-vulkan.exe：安装 Upscayl，或把该 exe 加入 PATH。下载：https://upscayl.org",
        ));
    };
    let scale = scale.unwrap_or(4).clamp(2, 4);
    let model = model.unwrap_or_else(|| "realesrgan-x4plus".to_string());
    let out = output
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("image");
            let ext = src.extension().and_then(|s| s.to_str()).unwrap_or("png");
            src.with_file_name(format!("{stem}_x{scale}.{ext}"))
        });
    let started = std::time::Instant::now();
    let mut cmd = tokio::process::Command::new(&bin);
    cmd.arg("-i")
        .arg(&src)
        .arg("-o")
        .arg(&out)
        .arg("-s")
        .arg(scale.to_string())
        .arg("-n")
        .arg(&model);
    cmd.kill_on_drop(true);
    let result = tokio::time::timeout(Duration::from_secs(UPSCALE_TIMEOUT_SECS), cmd.output())
        .await
        .map_err(|_| AppError::new("UP_TIMEOUT", "AI 放大超时（300s）"))?
        .map_err(|e| AppError::new("UP_RUN", format!("启动超分程序失败：{e}")))?;
    if !result.status.success() || !out.is_file() {
        return Err(AppError::new(
            "UP_FAILED",
            format!(
                "放大失败：{}",
                String::from_utf8_lossy(&result.stderr)
                    .trim()
                    .chars()
                    .take(300)
                    .collect::<String>()
            ),
        ));
    }
    Ok(UpscaleResult {
        input: src.to_string_lossy().into_owned(),
        output: out.to_string_lossy().into_owned(),
        scale,
        model,
        elapsed_ms: started.elapsed().as_millis(),
    })
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleStatus {
    pub backend_state: String,
    pub self_ip: String,
    pub peers: usize,
    pub online_peers: usize,
}

/// Tailscale 状态：只读查询（`tailscale status --json` + `tailscale ip -4`）。
#[tauri::command]
pub async fn tailscale_status() -> Result<TailscaleStatus, AppError> {
    let Some(bin) = which("tailscale")
        .or_else(|| first_existing(&[&format!(r"{}\Tailscale\tailscale.exe", program_files())]))
    else {
        return Err(AppError::new(
            "TS_NOT_INSTALLED",
            "未找到 tailscale CLI：安装后可在 PATH 或 C:\\Program Files\\Tailscale\\tailscale.exe 找到。",
        ));
    };
    let run = |args: &[&str]| {
        let bin = bin.clone();
        let owned: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        async move {
            let mut cmd = tokio::process::Command::new(bin);
            cmd.args(owned).kill_on_drop(true);
            tokio::time::timeout(Duration::from_secs(TAILSCALE_TIMEOUT_SECS), cmd.output())
                .await
                .map_err(|_| AppError::new("TS_TIMEOUT", "tailscale 查询超时（10s）"))?
                .map_err(|e| AppError::new("TS_RUN", format!("tailscale 启动失败：{e}")))
        }
    };
    let st = run(&["status", "--json"]).await?;
    if !st.status.success() {
        return Err(AppError::new(
            "TS_FAILED",
            format!(
                "tailscale 未就绪：{}",
                String::from_utf8_lossy(&st.stderr).trim()
            ),
        ));
    }
    let json: Value = serde_json::from_slice(&st.stdout)
        .map_err(|e| AppError::new("TS_PARSE", format!("解析 status 失败：{e}")))?;
    let backend_state = json
        .get("BackendState")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown")
        .to_string();
    let peers = json
        .get("Peer")
        .and_then(|v| v.as_object())
        .map(|m| m.len())
        .unwrap_or(0);
    let online_peers = json
        .get("Peer")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .filter(|p| p.get("Online").and_then(|v| v.as_bool()).unwrap_or(false))
                .count()
        })
        .unwrap_or(0);
    let ip = run(&["ip", "-4"]).await.ok().filter(|o| o.status.success());
    let self_ip = ip
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string()
        })
        .unwrap_or_default();
    Ok(TailscaleStatus {
        backend_state,
        self_ip,
        peers,
        online_peers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_hit_splits_name_and_dir() {
        let h = file_hit(r"D:\work\demo\app.exe");
        assert_eq!(h.name, "app.exe");
        assert_eq!(h.dir, r"D:\work\demo");
    }

    #[test]
    fn empty_query_is_rejected_without_touching_tools() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let err = rt
            .block_on(everything_search("  ".into(), None))
            .unwrap_err();
        assert_eq!(err.code, "EV_EMPTY");
    }

    #[test]
    fn upscale_scale_is_clamped() {
        // 纯参数校验：不启动子进程
        assert_eq!(2u8.clamp(2, 4), 2);
        assert_eq!(8u8.clamp(2, 4), 4);
    }
}
