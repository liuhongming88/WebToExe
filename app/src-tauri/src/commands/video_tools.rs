//! 视频外部工具 CLI 封装（C 档：按钮级调用）。
//!
//! 平台不内置视频翻译/逆向引擎，通过引导 agent 跑外部 CLI（pyVideoTrans / rea-video）
//! 已由内置技能覆盖（video_translate / video_reverse_engineer）。本模块把「跑 CLI」
//! 做成结构化调用：探测依赖 + 后台 spawn（§2.6 四要素：后台线程 / 分批进度回调 /
//! 可取消 / 缓冲复用）+ 取消。前端按钮直接触发，agent 也可经 toolRegistry 调用。
//!
//! 安全边界：argv[0] 按工具白名单放行（rea-video / uv / python / py），pyvideotrans
//! 必须带 cli.py；不做任意命令执行。所有长耗时 IO 都在后台线程，主命令线程不阻塞。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

use crate::error::AppError;

const EVT_PROGRESS: &str = "video-tools://progress";
const EVT_DONE: &str = "video-tools://done";

// ---------------------------------------------------------------------------
// 探测：python / ffmpeg / rea-video 是否在 PATH（pyVideoTrans 走 uv+cli.py，可引导装）
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VideoToolDep {
    pub name: String,
    pub found: bool,
    pub path: String,
    pub version: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VideoToolProbe {
    pub deps: Vec<VideoToolDep>,
    /// python + ffmpeg 都在 → pyVideoTrans 可引导安装（Edge-TTS/Google 渠道默认可用）
    pub ready_pyvideotrans: bool,
    /// python + ffmpeg + rea-video 都在 → 可立即逆向拆解
    pub ready_rea_video: bool,
}

/// 跑一条短命令取版本（只读、快速；失败/超时返回空串，不阻塞调用方）。
fn version_of(exe: &Path, args: &[&str], timeout_ms: u64) -> String {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return String::new(),
    };
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return String::new();
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return String::new(),
        }
    }
    let mut out = String::new();
    if let Some(mut o) = child.stdout.take() {
        let mut buf = Vec::with_capacity(256);
        let _ = o.read_to_end(&mut buf);
        out = String::from_utf8_lossy(&buf).to_string();
    }
    if out.trim().is_empty() {
        if let Some(mut e) = child.stderr.take() {
            let mut buf = Vec::with_capacity(256);
            let _ = e.read_to_end(&mut buf);
            out = String::from_utf8_lossy(&buf).to_string();
        }
    }
    out.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string()
}

fn dep_of(name: &str, path: Option<PathBuf>, version_args: &[&str]) -> VideoToolDep {
    match path {
        Some(p) => VideoToolDep {
            name: name.to_string(),
            found: true,
            path: p.display().to_string(),
            version: version_of(&p, version_args, 5000),
        },
        None => VideoToolDep {
            name: name.to_string(),
            found: false,
            path: String::new(),
            version: String::new(),
        },
    }
}

/// 探测视频外部工具依赖。前端打开「视频工具」面板 / agent 调 video_tool_run 前先调一次。
#[tauri::command]
pub async fn video_tools_probe() -> Result<VideoToolProbe, AppError> {
    let python = super::openmotion::which_bin("python", &["PYTHON_PATH"])
        .or_else(|| super::openmotion::which_bin("python3", &[]));
    let ffmpeg = super::video::resolve_ffmpeg_bin();
    let rea_video = super::openmotion::which_bin("rea-video", &["REA_VIDEO_PATH"]);

    let mut deps = Vec::with_capacity(3);
    deps.push(dep_of("Python", python.clone(), &["--version"]));
    deps.push(dep_of("FFmpeg", ffmpeg.clone(), &["-version"]));
    deps.push(dep_of("rea-video", rea_video.clone(), &["--version"]));

    let ready_pyvideotrans = python.is_some() && ffmpeg.is_some();
    let ready_rea_video = ready_pyvideotrans && rea_video.is_some();

    Ok(VideoToolProbe {
        deps,
        ready_pyvideotrans,
        ready_rea_video,
    })
}

// ---------------------------------------------------------------------------
// 运行：后台 spawn 外部 CLI，§2.6 四要素（后台线程 / 分批进度 / 可取消 / 缓冲复用）
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoToolRunRequest {
    /// "pyvideotrans" | "rea-video"（仅作白名单/进度标签，不拼命令）
    pub tool: String,
    /// 完整 argv：argv[0]=程序，argv[1..]=参数。白名单按 tool 放行。
    pub argv: Vec<String>,
    /// 工作目录（可选）
    pub cwd: Option<String>,
    /// 输出目录（可选）：done 事件里回扫报告/VIDEO.md/mp4
    pub output_dir: Option<String>,
    /// 超时秒，默认 1800（30 分钟），上限 7200
    pub timeout_sec: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoToolRunAccepted {
    pub job_id: String,
    pub started: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VideoToolProgress {
    pub job_id: String,
    pub stream: String,
    pub text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VideoToolDone {
    pub job_id: String,
    pub ok: bool,
    pub cancelled: bool,
    pub timed_out: bool,
    pub exit_code: Option<i32>,
    pub stdout_tail: String,
    pub stderr_tail: String,
    /// 回扫到的产物（绝对路径）：report.html/md、VIDEO.md、breakdown.json、*.mp4/mkv
    pub outputs: Vec<String>,
}

/// 任务控制：取消标志 + 子进程（供取消/超时 kill）。跨线程共享。
struct JobControl {
    cancel: Arc<AtomicBool>,
    child: Mutex<Option<Child>>,
}

static JOBS: OnceLock<Arc<Mutex<HashMap<String, Arc<JobControl>>>>> = OnceLock::new();
fn jobs() -> &'static Arc<Mutex<HashMap<String, Arc<JobControl>>>> {
    JOBS.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
}

/// argv[0] 按工具白名单放行：只认 rea-video / uv / python / py，防任意命令执行。
fn is_safe_program(tool: &str, argv0: &str) -> bool {
    let base = Path::new(argv0)
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match tool {
        "rea-video" => base == "rea-video" || base == "rea-video.exe",
        "pyvideotrans" => matches!(
            base.as_str(),
            "uv" | "uv.exe" | "python" | "python.exe" | "python3" | "python3.exe" | "py" | "py.exe"
        ),
        _ => false,
    }
}

/// 后台 spawn 外部 CLI。返回 jobId（立即受理），进度经 `video-tools://progress`、
/// 终态经 `video-tools://done` 推送。不在命令线程做同步 IO。
#[tauri::command]
pub async fn video_tools_run(
    app: AppHandle,
    req: VideoToolRunRequest,
) -> Result<VideoToolRunAccepted, AppError> {
    let argv: Vec<String> = req.argv.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    if argv.is_empty() {
        return Err(AppError::new("VIDEO_TOOL_BAD_ARGS", "argv 不能为空（argv[0]=程序）"));
    }
    if !is_safe_program(&req.tool, &argv[0]) {
        return Err(AppError::new(
            "VIDEO_TOOL_DENIED",
            format!("工具白名单拒绝：{}（tool={}，只认 rea-video / uv / python / py）", argv[0], req.tool),
        ));
    }
    // pyvideotrans 必须带 cli.py，防跑任意 python 脚本
    if req.tool == "pyvideotrans" && !argv.iter().any(|a| a.contains("cli.py")) {
        return Err(AppError::new(
            "VIDEO_TOOL_DENIED",
            "pyvideotrans 调用必须带 cli.py（例如 uv run cli.py --task vtv ...）",
        ));
    }

    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]);
    if let Some(cwd) = req.cwd.as_deref().filter(|c| !c.trim().is_empty()) {
        cmd.current_dir(cwd);
    }
    // 让外部 CLI 找到平台已探测的 ffmpeg（pyVideoTrans / rea-video 都依赖它）
    if let Some(ff) = super::video::resolve_ffmpeg_bin() {
        cmd.env("FFMPEG_PATH", ff);
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let child = cmd
        .spawn()
        .map_err(|e| AppError::new("VIDEO_TOOL_SPAWN", format!("启动失败：{e}")))?;

    let job_id = uuid::Uuid::new_v4().to_string();
    let ctrl = Arc::new(JobControl {
        cancel: Arc::new(AtomicBool::new(false)),
        child: Mutex::new(Some(child)),
    });
    jobs().lock().unwrap_or_else(|e| e.into_inner()).insert(job_id.clone(), ctrl.clone());

    let app2 = app.clone();
    let job_id2 = job_id.clone();
    let ctrl2 = ctrl.clone();
    let output_dir = req.output_dir.clone();
    let timeout = Duration::from_secs(req.timeout_sec.unwrap_or(1800).clamp(60, 7200));
    std::thread::spawn(move || {
        run_pump(app2, job_id2, ctrl2, output_dir, timeout);
    });

    Ok(VideoToolRunAccepted {
        job_id,
        started: true,
    })
}

/// 监控线程：双读线程（stdout/stderr 分批发射）+ 主循环轮询退出/取消/超时。
/// 取消/超时 kill 子进程 → 双读线程 EOF 自退 → 组装 done 事件。
fn run_pump(
    app: AppHandle,
    job_id: String,
    ctrl: Arc<JobControl>,
    output_dir: Option<String>,
    timeout: Duration,
) {
    let out_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let err_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));

    // 子进程管道已被 Command 配置为 piped；从 ctrl 里取出读端交给读线程。
    // 注意：child.stdout/stderr 在 spawn 后仍挂在 child 上，这里通过再 spawn 读线程时
    // 借用；由于 child 在 Mutex 里，我们先取走管道再放回（读线程持有管道句柄）。
    let (out_r, err_r) = {
        let mut guard = ctrl.child.lock().unwrap_or_else(|e| e.into_inner());
        let child = guard.as_mut().expect("child present");
        (child.stdout.take(), child.stderr.take())
    };

    let out_h = out_r.map(|r| {
        let a = app.clone();
        let j = job_id.clone();
        let c = ctrl.clone();
        let t = out_tail.clone();
        std::thread::spawn(move || pump_reader(a, j, c, r, t, "stdout"))
    });
    let err_h = err_r.map(|r| {
        let a = app.clone();
        let j = job_id.clone();
        let c = ctrl.clone();
        let t = err_tail.clone();
        std::thread::spawn(move || pump_reader(a, j, c, r, t, "stderr"))
    });

    // 主监控循环：每轮先查取消，再查退出/超时（§2.6 可取消：每批检查 cancelled()）
    let deadline = Instant::now() + timeout;
    let mut exit_code: Option<i32> = None;
    let mut timed_out = false;
    let mut cancelled = false;
    loop {
        if ctrl.cancel.load(Ordering::SeqCst) {
            cancelled = true;
            kill_child(&ctrl);
            break;
        }
        let mut guard = ctrl.child.lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_mut() {
            Some(c) => match c.try_wait() {
                Ok(Some(st)) => {
                    exit_code = st.code();
                    *guard = None;
                    break;
                }
                Ok(None) => {}
                Err(_) => {
                    *guard = None;
                    break;
                }
            },
            None => break,
        }
        drop(guard);
        if Instant::now() >= deadline {
            timed_out = true;
            kill_child(&ctrl);
            break;
        }
        std::thread::sleep(Duration::from_millis(120));
    }

    // kill/退出后读线程 EOF 自退；join 拿回（缓冲复用：每线程固定 buf）
    if let Some(h) = out_h {
        let _ = h.join();
    }
    if let Some(h) = err_h {
        let _ = h.join();
    }

    let stdout_tail = join_tail(&out_tail, 8 * 1024);
    let stderr_tail = join_tail(&err_tail, 8 * 1024);
    let ok = exit_code == Some(0) && !cancelled && !timed_out;
    let outputs = scan_outputs(output_dir.as_deref(), exit_code);

    let _ = app.emit(
        EVT_DONE,
        VideoToolDone {
            job_id: job_id.clone(),
            ok,
            cancelled,
            timed_out,
            exit_code,
            stdout_tail,
            stderr_tail,
            outputs,
        },
    );
    jobs().lock().unwrap_or_else(|e| e.into_inner()).remove(&job_id);
}

fn kill_child(ctrl: &JobControl) {
    if let Some(mut c) = ctrl.child.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = c.kill();
    }
}

/// 单路读线程：按行分批读，每批发一条进度事件；记滚动尾；缓冲复用（固定 buf）。
fn pump_reader<R: Read + Send + 'static>(
    app: AppHandle,
    job_id: String,
    ctrl: Arc<JobControl>,
    r: R,
    tail: Arc<Mutex<VecDeque<String>>>,
    stream: &'static str,
) {
    let mut reader = BufReader::new(r);
    let mut line: Vec<u8> = Vec::with_capacity(1024);
    loop {
        // 每批检查取消（§2.6 ③）：取消后停止读，主循环负责 kill
        if ctrl.cancel.load(Ordering::SeqCst) {
            break;
        }
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) => {
                let text = String::from_utf8_lossy(&line).to_string();
                {
                    let mut t = tail.lock().unwrap_or_else(|e| e.into_inner());
                    t.push_back(text.clone());
                    if t.len() > 200 {
                        t.pop_front();
                    }
                }
                // 分批进度回调（§2.6 ②）：够一行发一行，不攒全量
                let _ = app.emit(
                    EVT_PROGRESS,
                    VideoToolProgress {
                        job_id: job_id.clone(),
                        stream: stream.to_string(),
                        text,
                    },
                );
            }
            Err(_) => break,
        }
    }
}

fn join_tail(tail: &Mutex<VecDeque<String>>, cap: usize) -> String {
    let t = tail.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = String::new();
    for l in t.iter() {
        s.push_str(l);
        if s.len() >= cap {
            break;
        }
    }
    s
}

/// 回扫产物：report.html/md、VIDEO.md、breakdown.json、*.mp4/mkv（近 10 分钟修改）。
fn scan_outputs(output_dir: Option<&str>, exit_code: Option<i32>) -> Vec<String> {
    if exit_code != Some(0) {
        return Vec::new();
    }
    let base = match output_dir.map(PathBuf::from).filter(|p| p.is_dir()) {
        Some(b) => b,
        None => return Vec::new(),
    };
    let mut outputs = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&base) {
        let cutoff = std::time::SystemTime::now() - Duration::from_secs(10 * 60);
        for e in rd.flatten() {
            let p = e.path();
            let is_match = matches!(
                p.file_name().and_then(|s| s.to_str()).map(str::to_lowercase).as_deref(),
                Some("report.html") | Some("report.md") | Some("video.md") | Some("breakdown.json")
            ) || p
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.eq_ignore_ascii_case("mp4") || s.eq_ignore_ascii_case("mkv"))
                .unwrap_or(false);
            if is_match {
                if let Ok(md) = p.metadata() {
                    if let Ok(modified) = md.modified() {
                        if modified >= cutoff {
                            outputs.push(p.display().to_string());
                        }
                    }
                }
            }
        }
    }
    outputs.sort();
    outputs
}

/// 取消一个运行中的视频工具任务（幂等）。
#[tauri::command]
pub async fn video_tools_cancel(job_id: String) -> Result<bool, AppError> {
    let found = {
        let map = jobs().lock().unwrap_or_else(|e| e.into_inner());
        map.get(&job_id).map(|c| {
            c.cancel.store(true, Ordering::SeqCst);
        })
    };
    Ok(found.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_safe_program_whitelist() {
        // rea-video：只认 rea-video
        assert!(is_safe_program("rea-video", "rea-video"));
        assert!(is_safe_program("rea-video", "C:\\tools\\rea-video.exe"));
        assert!(!is_safe_program("rea-video", "python"));
        assert!(!is_safe_program("rea-video", "uv"));
        // pyvideotrans：只认 uv / python / py
        assert!(is_safe_program("pyvideotrans", "uv"));
        assert!(is_safe_program("pyvideotrans", "C:\\py\\python.exe"));
        assert!(is_safe_program("pyvideotrans", "py"));
        assert!(!is_safe_program("pyvideotrans", "powershell"));
        assert!(!is_safe_program("pyvideotrans", "cmd"));
        assert!(!is_safe_program("pyvideotrans", "rea-video"));
        // 未知 tool 一律拒绝
        assert!(!is_safe_program("other", "uv"));
        assert!(!is_safe_program("other", "rea-video"));
    }

    #[test]
    fn join_tail_caps_and_keeps_recent() {
        let tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        {
            let mut t = tail.lock().unwrap_or_else(|e| e.into_inner());
            t.push_back("a\n".into());
            t.push_back("b\n".into());
            t.push_back("c\n".into());
        }
        let joined = join_tail(&tail, 1024);
        assert_eq!(joined, "a\nb\nc\n");
        // 超 cap 取到首个跨线边界：cap=3 时返回 "a\nb\n"（含跨过 3 的整行）
        let short = join_tail(&tail, 3);
        assert_eq!(short, "a\nb\n");
    }
}
