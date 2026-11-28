#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// 进程 DPI 感知必须**在创建任何窗口之前**声明为 PerMonitorV2。
///
/// 不声明就会被 Windows 做坐标虚拟化：`innerSize()` 报 1476×1027、`devicePixelRatio` 报 1，
/// 真实窗口却是 1963×1366（133% 缩放）。于是同一套数字在「CSS 视口 / 原生窗口 / WebView2
/// 子窗口」三处各按各的理解换算，子 Webview 就会既偏位又缩水——正是
/// 「网页不随窗口自适应、压住左右两栏」的根因。声明后再无虚拟化，三者口径一致。
#[cfg(windows)]
fn enable_per_monitor_dpi() {
    #[link(name = "user32")]
    extern "system" {
        fn SetProcessDpiAwarenessContext(ctx: isize) -> i32;
    }
    #[link(name = "shcore")]
    extern "system" {
        fn SetProcessDpiAwareness(v: i32) -> i32;
    }
    const PER_MONITOR_AWARE_V2: isize = -4;
    const PER_MONITOR_AWARE: isize = -3;
    unsafe {
        // 先试 V2（Win10 1703+），失败退 V1，再退 shcore
        if SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2) == 0 {
            if SetProcessDpiAwarenessContext(PER_MONITOR_AWARE) == 0 {
                let _ = SetProcessDpiAwareness(2);
            }
        }
    }
}

/// 启动即杀掉同名的残留实例。
///
/// 两个 `web-to-exe.exe` 同时存在时，后起的那一个会因为 WebView2 用户数据目录被占用、
/// 同名 webview label 已存在（`a webview with label web-chat already exists` / 0x8007139F）
/// 而立刻退出——表现就是「双击一下黑屏一闪什么都没出来」。
/// 这里在创建任何窗口之前清掉旧实例，并等它真正退出、释放锁，再往下走。
#[cfg(windows)]
fn kill_leftover_instances() {
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> isize;
        fn Process32FirstW(snap: isize, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snap: isize, entry: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
        fn TerminateProcess(handle: isize, code: u32) -> i32;
        fn WaitForSingleObject(handle: isize, ms: u32) -> u32;
        fn CloseHandle(handle: isize) -> i32;
        fn GetCurrentProcessId() -> u32;
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct ProcessEntry32W {
        dwSize: u32,
        cntUsage: u32,
        th32ProcessID: u32,
        th32DefaultHeapID: usize,
        th32ModuleID: u32,
        cntThreads: u32,
        th32ParentProcessID: u32,
        pcPriClassBase: i32,
        dwFlags: u32,
        szExeFile: [u16; 260],
    }

    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_TIMEOUT: u32 = 258;
    const SELF_NAME: &str = "web-to-exe.exe";

    let me = unsafe { GetCurrentProcessId() };
    let mut victims: Vec<u32> = Vec::new();

    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == -1 || snap == 0 {
            return;
        }
        let mut entry: ProcessEntry32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<ProcessEntry32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut entry) != 0;
        while ok {
            if entry.th32ProcessID != 0 && entry.th32ProcessID != me {
                let name: String = entry
                    .szExeFile
                    .iter()
                    .take_while(|c| **c != 0)
                    .map(|c| *c as u8 as char)
                    .collect();
                if name.eq_ignore_ascii_case(SELF_NAME) {
                    victims.push(entry.th32ProcessID);
                }
            }
            entry.dwSize = std::mem::size_of::<ProcessEntry32W>() as u32;
            ok = Process32NextW(snap, &mut entry) != 0;
        }
        CloseHandle(snap);

        for pid in &victims {
            match OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, 0, *pid) {
                h if h != 0 => {
                    let _ = TerminateProcess(h, 1);
                    eprintln!("[启动] 已清理残留实例 pid={}", pid);
                    CloseHandle(h);
                }
                _ => eprintln!("[启动] 残留实例 pid={} 无法打开（可能属于其他用户/会话）", pid),
            }
        }
    }

    if victims.is_empty() {
        return;
    }

    // 等它真正退出（WebView2 的锁是进程退出后才释放的），最多 5 秒。
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let mut alive = 0usize;
        for pid in &victims {
            unsafe {
                let h = OpenProcess(SYNCHRONIZE, 0, *pid);
                if h != 0 {
                    let r = WaitForSingleObject(h, 0);
                    if r == WAIT_TIMEOUT {
                        alive += 1;
                    } else if r != WAIT_OBJECT_0 {
                        alive += 1; // 查不清就当它还活着，继续等
                    }
                    CloseHandle(h);
                }
            }
        }
        if alive == 0 || std::time::Instant::now() >= deadline {
            if alive > 0 {
                eprintln!("[启动] 警告：仍有 {} 个残留实例未退出，继续启动可能失败", alive);
            }
            // 给锁释放留一点余量
            std::thread::sleep(std::time::Duration::from_millis(400));
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(150));
    }
}

fn main() {
    #[cfg(windows)]
    kill_leftover_instances();
    #[cfg(windows)]
    enable_per_monitor_dpi();
    web_to_exe_lib::run()
}
