//! 技能系统：把写死在代码里的 Prompt 约束抽离为 %APPDATA%/WebToExe/skills/ 下的 md 文件。
//!
//! - 首次启动自动内置 cpp_console.md（纯控制台）与 cpp_gui.md（Win32 GUI）两个技能；
//! - 用户可在该目录自由增删 .md 文件，前端下拉框实时列出；
//! - 选中技能后，其内容被拼接到系统协议最前方，实现「不换代码、只换技能」的 Prompt 切换。

use serde::Serialize;

/// 技能元信息（文件名即技能 id，不含扩展名）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMeta {
    pub name: String,
    /// 展示标题：取 md 文件第一行 `# xxx`，取不到则用文件名
    pub title: String,
    pub bytes: usize,
    /// 目标语言：python / cpp。文件名以 python 开头的技能视为 Python 技能，
    /// 决定 write_code 落盘文件名与构建流水线。
    pub language: String,
    /// 技能包描述（manifest.json 的 description；散装 md 为空串）
    pub description: String,
    /// 技能包版本（manifest.json 的 version；散装 md 为空串）
    pub version: String,
    /// 是否为 zip 技能包安装的（skills/<id>/ 目录）；散装 md 为 false
    pub packaged: bool,
    /// 角色身份（如「资深 C++ 工程师」；散装 md / 旧技能包为空串 = 普通技能）
    pub role: String,
    /// 工作流 SOP（如「1.分析需求 -> 2.设计结构 -> 3.输出代码 -> 4.自查防秒退」）
    pub workflow: String,
    /// 交付标准（如「代码必须一次性编译通过」；修复闭环会带回给 AI）
    pub success_metrics: String,
}

/// 技能包清单（zip 根部的 manifest.json）。
/// role / workflow / success_metrics 为「角色智能体」扩展字段：
/// 缺省为空串，旧技能包不写这三个字段也能正常解析。
#[derive(Debug, serde::Deserialize, serde::Serialize)]
pub struct SkillManifest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_language")]
    pub language: String,
    /// 角色身份（可选）
    #[serde(default)]
    pub role: String,
    /// 工作流 SOP（可选）
    #[serde(default)]
    pub workflow: String,
    /// 交付标准（可选）
    #[serde(default)]
    pub success_metrics: String,
}

fn default_language() -> String {
    "cpp".to_string()
}

/// 单技能 prompt.md 大小红线：1MB（超出大概率是打包错误的仓库内容）
const MAX_SKILL_BYTES: u64 = 1024 * 1024;

/// 技能 id 白名单：仅字母数字 / _ / -，杜绝路径穿越与怪异目录名
fn valid_skill_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-')
}

/// 无 manifest.json 时按目录名合成清单：Gitee 仓库 zip 常是 repo-master/prompt.md，
/// 剥掉 -master / -main 后缀得到技能 id，非法字符一律折成连字符。
fn synthesize_manifest(prefix: &str) -> SkillManifest {
    let dir = prefix.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    let dir = dir
        .strip_suffix("-master")
        .or_else(|| dir.strip_suffix("-main"))
        .unwrap_or(dir);
    let mut id: String = dir
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    id = id.trim_matches('-').to_string();
    if id.is_empty() || id.len() > 64 {
        id = "gitee-skill".to_string();
    }
    SkillManifest {
        name: id.clone(),
        id,
        version: String::new(),
        description: String::new(),
        language: default_language(),
        role: String::new(),
        workflow: String::new(),
        success_metrics: String::new(),
    }
}

/// 技能语言归一化：html（H5 套壳 APK）/ python / cpp。
/// 散装 md 按文件名前缀识别；技能包按 manifest.language 识别。
fn normalize_language(raw: &str) -> String {
    let r = raw.to_ascii_lowercase();
    if r.starts_with("python") {
        "python".to_string()
    } else if r.starts_with("mobile") || r.starts_with("html") {
        "html".to_string()
    } else {
        "cpp".to_string()
    }
}

/// 内置技能名（不可卸载）
const BUILTIN_SKILLS: [&str; 6] = [
    "cpp_console",
    "cpp_console_utf8",
    "cpp_gui",
    "cpp_qt",
    "python",
    "mobile_web",
];

const CPP_CONSOLE_MD: &str = r#"# 技能：C++ 纯控制台程序（cpp_console）

你正在编写一个运行在 Windows 控制台中的纯 C++17 程序，使用 MinGW-w64 (g++ 13.2.0) 编译。

## 硬性约束
1. 只能使用 C++ 标准库（iostream、string、vector、limits、thread 等），禁止任何 GUI 库
   （Qt、EasyX、wxWidgets、ImGui、SFML、raylib 一律禁止）。
2. 必须包含完整的 int main() 函数与闭合的大括号。
3. 严禁秒退：程序结束前必须有明确的等待（如 std::cin.get()、菜单循环或倒计时）。
4. 如果程序需要用户输入，必须先 std::cout 打印提示语，再使用 std::cin，且能安全退出，严禁死循环。
5. 显式包含所有用到的头文件，严禁依赖隐式包含。
6. 代码必须完整放在 ```cpp 代码块中，严禁截断。
7. 需要「界面」时，用 ASCII 字符画 / 文字菜单模拟（如打印棋盘、菜单编号选择）。

## 全局规则（最高优先级）
- 保持代码简洁，严禁输出大段解释或前后缀文字；必须一次性输出完整可编译的代码块。
- 禁止使用本技能约束之外的第三方库 / API；未要求改动的部分必须原样保留。
"#;

const CPP_CONSOLE_UTF8_MD: &str = r#"---
name: cpp_console_utf8
description: 专门用于生成 Windows MinGW 环境下，绝对不会乱码、不会秒退的 C++17 控制台程序。
---

# 技能：C++ Windows 控制台防乱码专精（cpp_console_utf8）

你正在编写一个运行在 Windows CMD 中的 C++17 控制台程序，使用 MinGW (g++) 编译。
平台编译时会强制加上 `-finput-charset=UTF-8 -fexec-charset=UTF-8`，并在编译前自动给含中文的
控制台源码补上 `#include <windows.h>`、`#include <cstdlib>` 与 main 首行的 `system("chcp 65001 > nul");`。
落盘安检机会额外物理铲除 UTF-16 输出通道（见铁律 4），你写了也会被改掉。

## 🚨 核心铁律（违反任何一条，代码将彻底报废）
1. **绝对禁用任何 ANSI 转义符**：严禁使用 `\x1b[` 或 `\033[` 进行颜色控制或清屏。需要清屏请使用 `system("cls")`。
2. **严禁使用 Linux 专属头文件**：如 `<unistd.h>`, `<sys/xxx.h>` 等。
3. **必须包含系统头文件**：在文件最顶部必须包含 `#include <windows.h>` 和 `#include <cstdlib>`。
4. **严禁 UTF-16 输出通道**：禁止 `_setmode(_fileno(stdout), _O_U16TEXT)`、`std::wcout`、`std::wcin`、`L"中文"`。
   实测（同参数编译运行）：`wcout + _O_U16TEXT` 输出的是 UTF-16LE 字节（`22 6b ce 8f …`），
   控制台与运行探针按 UTF-8 读就是满屏 `�`，判乱码后回传重写，形成死循环。

## 🛡️ 防乱码架构（必须严格遵守）
MinGW 下「源码 UTF-8 + 控制台默认 GBK」是乱码根源。平台已锁定 UTF-8 编译参数，
你只需要保证「控制台代码页」与「字面量编码」一致，二选一：

**方案 A（最稳妥，强烈推荐）：纯英文 UI**
- 所有的菜单、提示语、游戏内文字，**全部使用纯英文或拼音**。
- 例：`cout << "Welcome to the game!" << endl;`

**方案 B（如果用户强制要求中文）：UTF-8 窄字符输出**
- 在 `main` 函数的第一行写：
  ```cpp
  system("chcp 65001 > nul");
  ```
- 之后直接用普通的 `std::cout` 输出中文（源码按 UTF-8 保存，平台按 UTF-8 编译）：
  ```cpp
  std::cout << "欢迎来到猜数字游戏" << std::endl;
  ```
- 输入用普通的 `std::cin`。
- 不要使用 `#pragma execution_character_set("utf-8")`（那是 MSVC 语法，MinGW 直接忽略）。
- 不要用 `SetConsoleOutputCP(65001)` 代替 `chcp`（对已打开的控制台句柄不生效）。

## 🏃‍♂️ 交互与防秒退
- 游戏的主循环必须能够响应退出指令（如输入 `q`）。
- 在 `main` 函数的 `return 0;` 之前，**必须加上** `system("pause");` 或 `std::cin.get();` 防止黑框秒退。
- 读输入后要清掉残留换行（`std::cin.ignore(...)`），否则菜单会连跳两屏。

## 📦 输出格式
- 只输出一个完整的 ```cpp 代码块，严禁讲废话。

## ✅ 交码前自查（三问，全过再输出）
1. 有没有出现 `wcout` / `L"` / `_O_U16TEXT`？（有就改掉）
2. 有没有出现 `\x1b[` / `\033[` 或 Linux 头文件？（有就改掉）
3. 含中文时，`main` 第一行有没有 `chcp 65001`、结尾有没有 `pause`？（缺就补上）

## 全局规则（最高优先级）
- 保持代码简洁，严禁输出大段解释或前后缀文字；必须一次性输出完整可编译的代码块。
- 禁止使用本技能约束之外的第三方库 / API；未要求改动的部分必须原样保留。
"#;

const CPP_GUI_MD: &str = r#"# 技能：C++ Win32 原生 GUI（cpp_gui）

你正在编写一个 Windows 桌面 GUI 程序，使用 MinGW-w64 (g++ 13.2.0) 编译，链接时平台会自动追加 -mwindows（隐藏控制台黑框）。

## 硬性约束
1. 只允许使用纯 Win32 API（#include <windows.h>），禁止 Qt/MFC/wxWidgets 等第三方框架。
2. 入口函数必须是：
   int WINAPI WinMain(HINSTANCE hInst, HINSTANCE hPrev, LPSTR lpCmdLine, int nCmdShow)
3. 在 #include <windows.h> 之前加 #define WIN32_LEAN_AND_MEAN，避免宏冲突。
4. 使用 CreateWindowEx 创建主窗口、标准消息循环（GetMessage/TranslateMessage/DispatchMessage），
   窗口过程用 LRESULT CALLBACK WndProc(HWND, UINT, WPARAM, LPARAM)。
5. 【严禁空窗口】必须在 WndProc 的 WM_CREATE 消息里用 CreateWindow 创建所有子控件
   （按钮用 "BUTTON"、编辑框用 "EDIT"、静态文本用 "STATIC"，父窗口句柄传 hwnd，
   hMenu 参数传控件 ID 如 (HMENU)1001），并处理 WM_COMMAND 响应按钮点击；
   不创建子控件的窗口是空白的，属于不合格代码。
6. 窗口必须能正常关闭：处理 WM_DESTROY 并调用 PostQuitMessage(0)，严禁关不掉的窗口。
7. 代码必须完整放在 ```cpp 代码块中，严禁截断；单文件即可，不要拆多文件。
8. 严禁使用 MSVC 独有的扩展语法（如 #pragma comment(lib,...) 之外的专有特性）。
9. 中文界面文案直接写中文（如 CreateWindow(...,"计算器",...)），不要加 u8 前缀、不要用宽字符 L""；
   编译器会自动把字符串转成 GBK 匹配 Win32 ANSI API，加 u8 反而会乱码。

## 视觉质量下限（必做——窗口丑 = 不合格代码）
生成的界面必须「一眼好看」，按以下 design tokens 执行：
1. 【字体】WndProc 的 WM_CREATE 里用 CreateFont(-18,0,0,0,FW_BOLD /*标题*/,FW_NORMAL /*正文*/,0,0,GB2312_CHARSET,
   OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,"微软雅黑") 创建字体（窄字符串，平台已转 GBK），
   存成 static HFONT，用 SendMessage(hwnd, WM_SETFONT, (WPARAM)hFont, TRUE) 绑定到**每一个**子控件；
   绝不允许出现默认 System 字体的锯齿感。
2. 【配色】统一柔和风格：窗口背景 RGB(248,250,252) 浅灰白；正文深灰 RGB(51,55,65)；
   主按钮活力蓝紫 RGB(88,101,242) 白字；次要控件底色 RGB(237,242,249)。
   禁止刺眼的纯黑底、纯白底、大红大绿撞色。
3. 【背景刷】static HBRUSH 在 WM_CREATE 里 CreateSolidBrush(RGB(248,250,252)) 创建一次（不要每次消息都建，会漏 GDI），
   WM_CTLCOLORSTATIC 里 SetBkColor(hdc, RGB(248,250,252)) 后返回该刷子，让静态文本与背景融为一体。
4. 【布局】内容四周边距 ≥ 20px、控件间距 ≥ 12px、按钮最小 110x38；主窗口最小 420x300，
   用 GetSystemMetrics(SM_CXSCREEN/SM_CYSCREEN) 计算后居中屏幕显示。
5. 【文案】界面文字用友好口语（「开始」「再来一局」「我赢了！」），禁止出现技术术语与英文报错。
6. 以上做不到 owner-draw 花活没关系，但字体统一雅黑 + 浅色背景 + 整齐间距这三条是底线，缺一即不合格。

## 全局规则（最高优先级）
- 保持代码简洁，严禁输出大段解释或前后缀文字；必须一次性输出完整可编译的代码块。
- 禁止使用本技能约束之外的第三方库 / API；未要求改动的部分必须原样保留。
"#;

const CPP_QT_MD: &str = r#"# 技能：C++ Qt6 桌面 GUI（cpp_qt）

你正在编写一个基于 Qt6 (MinGW 版) 的 Windows 桌面 GUI 程序。平台已配置 Qt 环境，
编译时会自动追加 Include/Lib 路径并链接 Qt6Core / Qt6Gui / Qt6Widgets，
编译成功后自动调用 windeployqt 把运行所需 DLL 打包到产物目录。

## 硬性约束
1. 请使用 Qt6 标准语法，确保包含所有需要用到的头文件
   （如 #include <QApplication>、#include <QWidget>、#include <QPushButton>）。
2. 入口必须是标准 int main(int argc, char *argv[])，第一行创建 QApplication app(argc, argv)。
3. 只用 Qt6Core / Qt6Gui / Qt6Widgets 三个模块的类（信号槽用 QObject::connect 新语法），
   禁止 Qt5 专有 API，禁止 Qt Network / Multimedia 等其他模块。
4. 主窗口必须 show() 并以 return app.exec() 结束；窗口关闭时程序能正常退出。
5. 代码必须完整放在 ```cpp 代码块中，严禁截断；单文件即可，不要拆多文件。
6. 禁止 qrc 资源文件、禁止 .pro / CMake 工程文件：平台只编译纯 .cpp 源码。
7. 中文界面文案直接用 UTF-8 字符串字面量（如 u8"确定"），禁止输出乱码。

## 全局规则（最高优先级）
- 保持代码简洁，严禁输出大段解释或前后缀文字；必须一次性输出完整可编译的代码块。
- 禁止使用本技能约束之外的第三方库 / API；未要求改动的部分必须原样保留。
"#;

const PYTHON_MD: &str = r#"# 技能：Python 脚本（python）

你正在编写一个 Python 3 程序，平台会用 PyInstaller 把它打包成 Windows exe。

## 硬性约束
1. 只使用 Python 标准库（sys、os、math、json、random、time 等），禁止第三方库（requests、numpy 等无法打包）。
2. 禁止 GUI 框架（tkinter 之外的都禁止；需要界面时用文字菜单 / ASCII 字符画模拟）。
3. 程序入口使用 `if __name__ == "__main__":`，必须包含完整可运行逻辑，严禁只写函数不调用。
4. 输入用 input()，输出用 print()；提示语要明确（如 `print("请输入第一个数字：")`）。
5. 严禁死循环；交互结束后要能正常退出，或提示「按回车键退出」并 input()。
6. 代码必须完整放在 ```python 代码块中，严禁截断；单文件即可（平台写入 src/main.py）。
7. 所有中文文本使用 UTF-8，不要输出乱码。

## 全局规则（最高优先级）
- 保持代码简洁，严禁输出大段解释或前后缀文字；必须一次性输出完整可编译的代码块。
- 禁止使用本技能约束之外的第三方库 / API；未要求改动的部分必须原样保留。
"#;

const MOBILE_WEB_MD: &str = r#"# 技能：H5 移动端网页（mobile_web）

你正在编写一个运行在安卓手机上的 H5 网页应用，平台会把它套进预置的 WebView 壳，打包成 app.apk 一键安装到手机。

## 硬性约束
1. 只输出一个完整的 index.html（以 <!DOCTYPE html> 开头）：所有 CSS 写在 <style> 里、
   所有 JS 写在 <script> 里，严禁引用任何外部文件、CDN、网络字体或在线图片。
2. <head> 里必须包含 <meta name="viewport" content="width=device-width, initial-scale=1.0"> 以适配手机屏幕。
3. 代码必须完整放在 ```html 代码块中，严禁截断；平台会自动写入 src/index.html。
4. 触屏优先：可点元素至少 44px，核心交互严禁依赖 :hover（手机没有鼠标悬停）。
5. 完全离线可用：断网时全部功能正常；需要图形/音效时用 Emoji、CSS、Canvas 或 Web Audio 现做。
6. 所有中文文本使用 UTF-8，禁止输出乱码。

## 全局规则（最高优先级）
- 保持代码简洁，严禁输出大段解释或前后缀文字；必须一次性输出完整可运行的代码块。
- 禁止使用本技能约束之外的第三方库 / API；未要求改动的部分必须原样保留。
"#;

fn skills_dir() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("skills")
}

/// 内置技能版本号：升级内置技能（如 cpp_gui 加视觉质量层）时 +1，
/// ensure_default_skills 会把旧标记/无标记的内置文件升级到当前版，自定义内容备份保留。
const BUILTIN_SKILL_VERSION: u32 = 2;
const BUILTIN_MARKER_PREFIX: &str = "<!-- wte-builtin:v";

fn builtin_marker() -> String {
    format!("{BUILTIN_MARKER_PREFIX}{BUILTIN_SKILL_VERSION} -->\n")
}

/// 解析文件头部内置标记的版本号；无标记返回 None（旧版内置或用户自定义）。
fn existing_builtin_version(content: &str) -> Option<u32> {
    let rest = content.trim_start().strip_prefix(BUILTIN_MARKER_PREFIX)?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

/// 启动时确保技能目录存在并写入内置技能；内置文件带版本标记：
/// - 不存在 → 写入当前版
/// - 头部标记版本低于当前 → 覆盖升级（旧内容备份为 `<file>.user-bak-<ts>.md`，绝不静默丢用户修改）
/// - 头部标记已是当前版 → 不动（保留用户对内置技能的微调）
/// - 无标记（历史上第一版内置就没写标记）→ 备份后升级，一次性把存量用户带上来
pub fn ensure_default_skills() {
    let dir = skills_dir();
    let _ = std::fs::create_dir_all(&dir);
    for (file, body) in [
        ("cpp_console.md", CPP_CONSOLE_MD),
        ("cpp_console_utf8.md", CPP_CONSOLE_UTF8_MD),
        ("cpp_gui.md", CPP_GUI_MD),
        ("cpp_qt.md", CPP_QT_MD),
        ("python.md", PYTHON_MD),
        ("mobile_web.md", MOBILE_WEB_MD),
    ] {
        let path = dir.join(file);
        let needs_write = if !path.exists() {
            true
        } else {
            match std::fs::read_to_string(&path) {
                Ok(existing) => existing_builtin_version(&existing) != Some(BUILTIN_SKILL_VERSION),
                Err(_) => false, // 读不动就不碰：宁可旧版可用，也不把技能搞丢
            }
        };
        if !needs_write {
            continue;
        }
        if path.exists() {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = std::fs::copy(&path, dir.join(format!("{file}.user-bak-{ts}.md")));
        }
        let _ = std::fs::write(&path, format!("{}{}", builtin_marker(), body));
    }
}

/// 列出技能目录下全部技能：散装 .md + 技能包目录（含 manifest.json + prompt.md），按 id 排序。
#[tauri::command]
pub async fn get_skills() -> Result<Vec<SkillMeta>, crate::error::AppError> {
    ensure_default_skills();
    let dir = skills_dir();
    let mut out: Vec<SkillMeta> = Vec::new();
    let rd = std::fs::read_dir(&dir)
        .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    for ent in rd.flatten() {
        let path = ent.path();
        if path.is_dir() {
            // 技能包目录：必须同时具备 manifest.json 与 prompt.md
            let manifest_path = path.join("manifest.json");
            let prompt_path = path.join("prompt.md");
            if !(manifest_path.is_file() && prompt_path.is_file()) {
                continue;
            }
            let body = std::fs::read_to_string(&manifest_path).unwrap_or_default();
            let Ok(m) = serde_json::from_str::<SkillManifest>(&body) else {
                continue;
            };
            if !valid_skill_id(&m.id) {
                continue;
            }
            let prompt = std::fs::read_to_string(&prompt_path).unwrap_or_default();
            out.push(SkillMeta {
                name: m.id,
                title: if m.name.is_empty() { "未命名技能包".to_string() } else { m.name },
                bytes: prompt.len(),
                language: normalize_language(&m.language),
                description: m.description,
                version: m.version,
                packaged: true,
                role: m.role,
                workflow: m.workflow,
                success_metrics: m.success_metrics,
            });
            continue;
        }
        if path.extension().and_then(|s| s.to_str()) != Some("md") {
            continue;
        }
        let name = match path.file_stem().and_then(|s| s.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        // 内置技能升级时的用户备份文件（<id>.user-bak-<ts>.md）不是技能，不进列表
        if name.contains(".user-bak-") {
            continue;
        }
        let body = std::fs::read_to_string(&path).unwrap_or_default();
        let title = body
            .lines()
            .find(|l| l.trim_start().starts_with('#'))
            .map(|l| l.trim_start().trim_start_matches('#').trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| name.clone());
        let language = normalize_language(&name);
        out.push(SkillMeta {
            name,
            title,
            bytes: body.len(),
            language,
            description: String::new(),
            version: String::new(),
            packaged: false,
            role: String::new(),
            workflow: String::new(),
            success_metrics: String::new(),
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// 读取单个技能的全文：散装 md 读 <name>.md；技能包读 <name>/prompt.md。
/// 防路径穿越：技能名只允许字母数字 / _ / -。
#[tauri::command]
pub async fn read_skill(name: String) -> Result<String, crate::error::AppError> {
    if !valid_skill_id(&name) {
        return Err(crate::error::AppError::new("SKILL_INVALID", "非法的技能名"));
    }
    let dir = skills_dir();
    let pkg_prompt = dir.join(&name).join("prompt.md");
    if pkg_prompt.is_file() {
        return std::fs::read_to_string(&pkg_prompt)
            .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()));
    }
    let path = dir.join(format!("{name}.md"));
    let body = std::fs::read_to_string(&path).map_err(|_| {
        crate::error::AppError::new("SKILL_NOT_FOUND", format!("技能 {name} 不存在"))
    })?;
    Ok(body)
}

/// 弹出文件对话框选择技能包 zip（返回 None 表示用户取消）。
#[tauri::command]
pub async fn pick_skill_package(
    app: tauri::AppHandle,
) -> Result<Option<String>, crate::error::AppError> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .add_filter("技能包", &["zip"])
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok());
    Ok(picked.map(|p| p.to_string_lossy().to_string()))
}

/// 安装技能包：解压 zip 到 %APPDATA%/WebToExe/skills/<id>/。
///
/// zip 结构：manifest.json（id/name/version/description/language）+ prompt.md，
/// 允许包外多一层目录前缀（如 myskill/manifest.json、Gitee 仓库的 repo-master/ 套层）。
/// manifest.json 缺失时以 prompt.md 定位技能根目录，并按目录名合成清单（剥 -master/-main 后缀）。
/// 安全：拒绝含 .. / 绝对路径 / 盘符的 zip entry，id 走白名单校验。
#[tauri::command]
pub async fn install_skill_package(zip_path: String) -> Result<SkillMeta, crate::error::AppError> {
    use crate::error::AppError;
    use std::io::Read;

    let file = std::fs::File::open(&zip_path).map_err(|e| {
        AppError::new("SKILL_PKG_IO", format!("无法打开技能包：{e}"))
    })?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| AppError::new("SKILL_PKG_INVALID", format!("不是有效的 zip 文件：{e}")))?;

    // 找标记文件的最短目录前缀（兼容 zip 根直出 / Gitee 仓库单层目录包裹两种打包方式）。
    // 优先 manifest.json；没有则以 prompt.md 为标记（Gitee 技能仓库允许只提交 prompt.md）。
    fn find_prefix(
        zip: &mut zip::ZipArchive<std::fs::File>,
        marker: &str,
    ) -> Result<Option<String>, AppError> {
        let mut prefix: Option<String> = None;
        for i in 0..zip.len() {
            let entry = zip
                .by_index(i)
                .map_err(|e| AppError::new("SKILL_PKG_INVALID", e.to_string()))?;
            let name = entry.name().replace('\\', "/");
            if name.ends_with(marker) {
                let p = name[..name.len() - marker.len()].to_string();
                if prefix.as_deref().map_or(true, |cur| p.len() < cur.len()) {
                    prefix = Some(p);
                }
            }
        }
        Ok(prefix)
    }
    let manifest_prefix = find_prefix(&mut zip, "manifest.json")?;
    let prefix = match manifest_prefix {
        Some(p) => p,
        None => find_prefix(&mut zip, "prompt.md")?.ok_or_else(|| {
            AppError::new("SKILL_PKG_INVALID", "技能包缺少 manifest.json 或 prompt.md")
        })?,
    };

    // 读取并校验 manifest；Gitee 仓库常没有 manifest.json，此时按目录名合成一份
    let manifest: SkillManifest = {
        match zip.by_name(&format!("{prefix}manifest.json")) {
            Ok(mut entry) => {
                let mut body = String::new();
                entry.read_to_string(&mut body).map_err(|e| {
                    AppError::new("SKILL_PKG_INVALID", format!("manifest.json 读取失败：{e}"))
                })?;
                serde_json::from_str(&body).map_err(|e| {
                    AppError::new("SKILL_PKG_INVALID", format!("manifest.json 解析失败：{e}"))
                })?
            }
            Err(_) => synthesize_manifest(&prefix),
        }
    };
    if !valid_skill_id(&manifest.id) {
        return Err(AppError::new(
            "SKILL_PKG_INVALID",
            "manifest.json 的 id 非法：只允许字母、数字、下划线、连字符（≤64 字符）",
        ));
    }
    if manifest.name.trim().is_empty() {
        return Err(AppError::new("SKILL_PKG_INVALID", "manifest.json 缺少 name 字段"));
    }

    // 目标目录：skills/<id>/，已存在先清空（同名覆盖 = 升级）
    let target = skills_dir().join(&manifest.id);
    if target.exists() {
        std::fs::remove_dir_all(&target)
            .map_err(|e| AppError::internal().with_detail(format!("清理旧版本失败：{e}")))?;
    }
    std::fs::create_dir_all(&target)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    let mut has_prompt = false;
    let mut prompt_bytes = 0usize;
    let result = (|| -> Result<(), AppError> {
        for i in 0..zip.len() {
            let mut entry = zip
                .by_index(i)
                .map_err(|e| AppError::new("SKILL_PKG_INVALID", e.to_string()))?;
            let name = entry.name().replace('\\', "/");
            if !name.starts_with(&prefix) {
                continue; // 只解压包内文件，忽略 zip 里其他位置的杂项
            }
            let rel = &name[prefix.len()..];
            if rel.is_empty() {
                continue;
            }
            // 防路径穿越：拒绝 ..、绝对路径、Windows 盘符
            let rel_path = std::path::Path::new(rel);
            let bad = rel_path.components().any(|c| {
                matches!(
                    c,
                    std::path::Component::ParentDir
                        | std::path::Component::RootDir
                        | std::path::Component::Prefix(_)
                )
            });
            if bad {
                return Err(AppError::new(
                    "SKILL_PKG_UNSAFE",
                    format!("技能包包含非法路径：{rel}"),
                ));
            }
            let out = target.join(rel_path);
            if name.ends_with('/') {
                std::fs::create_dir_all(&out)
                    .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
                continue;
            }
            if let Some(parent) = out.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
            }
            let mut w = std::fs::File::create(&out)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
            std::io::copy(&mut entry, &mut w)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
            if rel == "prompt.md" {
                has_prompt = true;
                prompt_bytes = std::fs::metadata(&out).map(|m| m.len() as usize).unwrap_or(0);
            }
        }
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_dir_all(&target);
        return Err(e);
    }
    if !has_prompt {
        let _ = std::fs::remove_dir_all(&target);
        return Err(AppError::new("SKILL_PKG_INVALID", "技能包缺少 prompt.md"));
    }

    // Gitee 仓库只提交了 prompt.md（清单为合成）：把合成清单落盘成 manifest.json，
    // 否则 get_skills 列表因缺清单而跳过这个技能目录，安装了却看不见。
    let manifest_file = target.join("manifest.json");
    if !manifest_file.exists() {
        let body = serde_json::to_string_pretty(&manifest)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        if let Err(e) = std::fs::write(&manifest_file, body) {
            let _ = std::fs::remove_dir_all(&target);
            return Err(AppError::internal().with_detail(format!("manifest.json 写入失败：{e}")));
        }
    }

    Ok(SkillMeta {
        name: manifest.id,
        title: manifest.name,
        bytes: prompt_bytes,
        language: normalize_language(&manifest.language),
        description: manifest.description,
        version: manifest.version,
        packaged: true,
        role: manifest.role,
        workflow: manifest.workflow,
        success_metrics: manifest.success_metrics,
    })
}

/// 卸载技能：删除技能包目录或散装 md；内置技能（cpp_console/cpp_gui/python）拒绝卸载。
#[tauri::command]
pub async fn uninstall_skill(name: String) -> Result<(), crate::error::AppError> {
    use crate::error::AppError;
    if !valid_skill_id(&name) {
        return Err(AppError::new("SKILL_INVALID", "非法的技能名"));
    }
    if BUILTIN_SKILLS.contains(&name.as_str()) {
        return Err(AppError::new("SKILL_BUILTIN", "内置技能不可卸载"));
    }
    let dir = skills_dir();
    let pkg = dir.join(&name);
    if pkg.is_dir() {
        std::fs::remove_dir_all(&pkg)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        return Ok(());
    }
    let md = dir.join(format!("{name}.md"));
    if md.is_file() {
        std::fs::remove_file(&md).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        return Ok(());
    }
    Err(AppError::new("SKILL_NOT_FOUND", format!("技能 {name} 不存在")))
}

// ---------- Gitee 技能发现与一键安装 ----------

/// Gitee 仓库条目（技能发现弹窗使用，字段与前端 camelCase 对齐）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GiteeSkillRepo {
    pub owner: String,
    pub repo: String,
    pub name: String,
    pub description: String,
    pub stars: u64,
    pub updated_at: String,
    pub html_url: String,
}

/// Gitee 搜索接口的最小反序列化结构（其余字段由 serde 自动忽略）。
#[derive(Debug, serde::Deserialize)]
struct GiteeRepoRaw {
    #[serde(default)]
    full_name: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    stargazers_count: u64,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    html_url: String,
}

/// 最小 percent-encoding：仅保留 RFC 3986 未保留字符，其余（含中文）统一转 %XX。
fn url_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 3);
    for &b in raw.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// owner/repo 白名单：仅 [A-Za-z0-9._-]，且拒绝空串 / 纯点（防路径注入）。
fn valid_gitee_segment(s: &str, max_len: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && !s.starts_with('.')
        && s != "."
        && s != ".."
}

/// 搜索 Gitee 技能仓库：query 为空时默认 "WebToExe-Skill"，按 star 数降序取前 20 条。
/// 注意：Gitee 匿名搜索可能返回空列表（官方限制），前端需引导用户确认网络或稍后再试。
#[tauri::command]
pub async fn search_gitee_skills(
    query: String,
) -> Result<Vec<GiteeSkillRepo>, crate::error::AppError> {
    use crate::error::AppError;

    let q = {
        let t = query.trim();
        if t.is_empty() { "WebToExe-Skill" } else { t }
    };
    // Gitee v5：sort 指定排序字段（stars_count），order 只接受 asc / desc
    let url = format!(
        "https://gitee.com/api/v5/search/repositories?q={}&sort=stars_count&order=desc&per_page=20",
        url_encode(q)
    );
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .user_agent("WebToExe/1.0 (Windows; skill discover)")
        .build()
        .map_err(|e| {
            AppError::new("GITEE_SEARCH_FAILED", "Gitee 客户端初始化失败")
                .with_detail(e.to_string())
        })?;
    let resp = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| {
            AppError::new("GITEE_SEARCH_FAILED", "Gitee 搜索请求失败，请检查网络")
                .with_detail(e.to_string())
        })?;
    if !resp.status().is_success() {
        return Err(AppError::new(
            "GITEE_SEARCH_FAILED",
            format!("Gitee 搜索失败：HTTP {}", resp.status()),
        ));
    }
    // reqwest 未开启 json feature：先取文本，再用 serde_json 解析
    let body = resp.text().await.map_err(|e| {
        AppError::new("GITEE_SEARCH_FAILED", "Gitee 搜索响应读取失败").with_detail(e.to_string())
    })?;
    let raws: Vec<GiteeRepoRaw> = serde_json::from_str(&body).map_err(|e| {
        AppError::new("GITEE_SEARCH_FAILED", "Gitee 搜索结果解析失败")
            .with_detail(e.to_string())
    })?;

    Ok(raws
        .into_iter()
        .filter_map(|r| {
            let full = r.full_name.trim().to_string();
            let mut parts = full.splitn(2, '/');
            let owner = parts.next().unwrap_or("").trim().to_string();
            let repo = parts
                .next()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| r.name.trim().to_string());
            if owner.is_empty() || repo.is_empty() {
                return None;
            }
            Some(GiteeSkillRepo {
                owner,
                repo,
                name: if r.name.trim().is_empty() { full } else { r.name },
                description: r.description,
                stars: r.stargazers_count,
                updated_at: r.updated_at,
                html_url: r.html_url,
            })
        })
        .collect())
}

/// Gitee 发行版（Release）里的单个附件
#[derive(Debug, Clone, serde::Deserialize)]
struct GiteeReleaseAsset {
    name: String,
    browser_download_url: String,
}

/// Gitee 发行版信息（只取安装技能用得到的字段）
#[derive(Debug, serde::Deserialize)]
struct GiteeRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    assets: Vec<GiteeReleaseAsset>,
}

/// 查询仓库最新发行版。Gitee 匿名可访问；无发行版或网络异常时返回 None（不报错，交给后续回退）。
async fn fetch_latest_release(
    client: &reqwest::Client,
    owner: &str,
    repo: &str,
) -> Option<GiteeRelease> {
    let url = format!("https://gitee.com/api/v5/repos/{owner}/{repo}/releases/latest");
    let resp = client.get(&url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    serde_json::from_str::<GiteeRelease>(&body).ok()
}

/// 在发行版附件里找文件名以 filename 结尾的附件（大小写不敏感）。
/// 只接受 gitee.com 的下载地址：附件 URL 来自服务端响应，必须锁死域名。
fn find_asset_url(release: &GiteeRelease, filename: &str) -> Option<String> {
    let want = filename.to_ascii_lowercase();
    release
        .assets
        .iter()
        .find(|a| {
            a.name.to_ascii_lowercase().ends_with(&want)
                && a.browser_download_url.starts_with("https://gitee.com/")
        })
        .map(|a| a.browser_download_url.clone())
}

/// 从 Gitee 仓库一键安装技能。
///
/// 技能文件的两种发布方式，按优先级尝试（均为匿名可访问，实测通过）：
///   ① 发行版附件：`/api/v5/repos/{owner}/{repo}/releases/latest` → `releases/download/{tag}/prompt.md`
///      （技能作者用 Release 发布最省事，官方测试仓库 WebToExe/min-gw 就是这种方式）
///   ② 仓库源码：`raw/{master|main}/prompt.md`（文件直接提交在仓库根目录时）
/// manifest.json 同样两级回退，两者都缺时按仓库名合成清单（剥 -master/-main 后缀）。
#[tauri::command]
pub async fn install_skill_from_gitee(
    owner: String,
    repo: String,
) -> Result<SkillMeta, crate::error::AppError> {
    use crate::error::AppError;

    let owner = owner.trim().to_string();
    let repo = repo.trim().to_string();
    if !valid_gitee_segment(&owner, 64) || !valid_gitee_segment(&repo, 100) {
        return Err(AppError::new(
            "SKILL_GITEE_INVALID",
            "owner / repo 只能包含字母、数字、点、下划线、连字符",
        ));
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .user_agent("WebToExe/1.0 (Windows; skill install)")
        .build()
        .map_err(|e| {
            AppError::new("SKILL_GITEE_DOWNLOAD_FAILED", "Gitee 客户端初始化失败")
                .with_detail(e.to_string())
        })?;

    // —— ① 优先：最新发行版的 prompt.md 附件 ——
    let release = fetch_latest_release(&client, &owner, &repo).await;
    let mut prompt_bytes: Option<Vec<u8>> = None;
    let mut tried: Vec<String> = Vec::new();

    match release.as_ref() {
        Some(rel) => match find_asset_url(rel, "prompt.md") {
            Some(url) => match client.get(&url).send().await {
                Ok(r) if r.status().is_success() => match r.bytes().await {
                    Ok(b) if !b.is_empty() => prompt_bytes = Some(b.to_vec()),
                    Ok(_) => tried.push(format!("Release {} 的 prompt.md 为空", rel.tag_name)),
                    Err(e) => tried.push(format!("Release 附件读取失败：{e}")),
                },
                Ok(r) => tried.push(format!("Release 附件 HTTP {}", r.status())),
                Err(e) => tried.push(format!("Release 附件下载失败：{e}")),
            },
            None => tried.push(format!("Release {} 没有 prompt.md 附件", rel.tag_name)),
        },
        None => tried.push("仓库没有可用的发行版".to_string()),
    }

    // —— ② 回退：仓库源码 raw/{master|main}/prompt.md ——
    if prompt_bytes.is_none() {
        for branch in ["master", "main"] {
            let url = format!("https://gitee.com/{owner}/{repo}/raw/{branch}/prompt.md");
            match client.get(&url).send().await {
                Ok(resp) if resp.status().is_success() => match resp.bytes().await {
                    Ok(bytes) if !bytes.is_empty() => {
                        prompt_bytes = Some(bytes.to_vec());
                        break;
                    }
                    Ok(_) => tried.push(format!("raw/{branch} 的 prompt.md 为空")),
                    Err(e) => tried.push(format!("raw/{branch} 读取失败：{e}")),
                },
                Ok(resp) => tried.push(format!("raw/{branch} HTTP {}", resp.status())),
                Err(e) => tried.push(format!("raw/{branch} 请求失败：{e}")),
            }
        }
    }

    let prompt_bytes = prompt_bytes.ok_or_else(|| {
        AppError::new(
            "SKILL_GITEE_DOWNLOAD_FAILED",
            format!(
                "未能获取 prompt.md（{}）。请确认仓库公开，并把 prompt.md 上传为发行版附件，或提交到仓库根目录",
                tried.join("；")
            ),
        )
    })?;
    if prompt_bytes.len() as u64 > MAX_SKILL_BYTES {
        return Err(AppError::new(
            "SKILL_PKG_INVALID",
            format!("prompt.md 超过 1MB 上限（{} 字节）", prompt_bytes.len()),
        ));
    }

    // —— manifest.json 可选：Release 附件 → raw 源码 → 按仓库名合成 ——
    let mut manifest_text: Option<String> = None;
    if let Some(rel) = release.as_ref() {
        if let Some(url) = find_asset_url(rel, "manifest.json") {
            if let Ok(r) = client.get(&url).send().await {
                if r.status().is_success() {
                    manifest_text = r.text().await.ok().filter(|t| !t.trim().is_empty());
                }
            }
        }
    }
    if manifest_text.is_none() {
        for branch in ["master", "main"] {
            let url = format!("https://gitee.com/{owner}/{repo}/raw/{branch}/manifest.json");
            if let Ok(r) = client.get(&url).send().await {
                if r.status().is_success() {
                    let body = r.text().await.unwrap_or_default();
                    if !body.trim().is_empty() {
                        manifest_text = Some(body);
                        break;
                    }
                }
            }
        }
    }
    let manifest: SkillManifest = match manifest_text {
        Some(body) => serde_json::from_str(&body).map_err(|e| {
            AppError::new("SKILL_PKG_INVALID", format!("manifest.json 解析失败：{e}"))
        })?,
        None => synthesize_manifest(&format!("{repo}/")),
    };
    if !valid_skill_id(&manifest.id) {
        return Err(AppError::new(
            "SKILL_PKG_INVALID",
            "manifest.json 的 id 非法：只允许字母、数字、下划线、连字符（≤64 字符）",
        ));
    }
    if manifest.name.trim().is_empty() {
        return Err(AppError::new("SKILL_PKG_INVALID", "manifest.json 缺少 name 字段"));
    }

    // 落盘：skills/<id>/{prompt.md, manifest.json}（覆盖旧版本；失败清理不留半成品）
    let dir = skills_dir();
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let target = dir.join(&manifest.id);
    if target.exists() {
        std::fs::remove_dir_all(&target)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let write_result = (|| -> Result<(), AppError> {
        std::fs::create_dir_all(&target)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        std::fs::write(target.join("prompt.md"), &prompt_bytes)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        let manifest_body = serde_json::to_string_pretty(&manifest)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        std::fs::write(target.join("manifest.json"), manifest_body)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        Ok(())
    })();
    if let Err(e) = write_result {
        let _ = std::fs::remove_dir_all(&target);
        return Err(e);
    }

    Ok(SkillMeta {
        name: manifest.id,
        title: manifest.name,
        bytes: prompt_bytes.len(),
        language: normalize_language(&manifest.language),
        description: manifest.description,
        version: manifest.version,
        packaged: true,
        role: manifest.role,
        workflow: manifest.workflow,
        success_metrics: manifest.success_metrics,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_skills_have_key_rules() {
        assert!(CPP_CONSOLE_MD.contains("int main()"));
        assert!(CPP_CONSOLE_MD.contains("严禁秒退"));
        assert!(CPP_CONSOLE_UTF8_MD.contains("chcp 65001 > nul"));
        assert!(CPP_CONSOLE_UTF8_MD.contains("system(\"cls\")"));
        assert!(!CPP_CONSOLE_UTF8_MD.contains("wcout << L"));
        assert!(CPP_GUI_MD.contains("WinMain"));
        assert!(CPP_GUI_MD.contains("-mwindows"));
        assert!(CPP_GUI_MD.contains("WIN32_LEAN_AND_MEAN"));
        assert!(PYTHON_MD.contains("PyInstaller"));
        assert!(PYTHON_MD.contains("src/main.py"));
        assert!(MOBILE_WEB_MD.contains("viewport"));
        assert!(MOBILE_WEB_MD.contains("index.html"));
        // 全局规则（.cursorrules 机制）：所有内置技能都必须带这一节
        for md in [
            CPP_CONSOLE_MD,
            CPP_CONSOLE_UTF8_MD,
            CPP_GUI_MD,
            CPP_QT_MD,
            PYTHON_MD,
            MOBILE_WEB_MD,
        ] {
            assert!(md.contains("## 全局规则（最高优先级）"));
        }
        assert_eq!(normalize_language("mobile_web"), "html");
        assert_eq!(normalize_language("python"), "python");
        assert_eq!(normalize_language("cpp_gui"), "cpp");
    }

    #[test]
    fn default_skills_written_once() {
        ensure_default_skills();
        let dir = skills_dir();
        assert!(dir.join("cpp_console.md").exists());
        assert!(dir.join("cpp_console_utf8.md").exists());
        assert!(dir.join("cpp_gui.md").exists());
        assert!(dir.join("python.md").exists());
        // 升级后的内置技能必须带当前版本标记 + 视觉质量层（儿童模式 UI 漂亮的根基）
        let gui = std::fs::read_to_string(dir.join("cpp_gui.md")).unwrap();
        assert!(
            existing_builtin_version(&gui) == Some(BUILTIN_SKILL_VERSION),
            "cpp_gui.md 缺少当前内置版本标记"
        );
        assert!(gui.contains("视觉质量下限"), "cpp_gui.md 缺少视觉质量层");
    }

    /// M2 三模式特色化：无标记的旧版内置文件必须被升级，且旧内容备份保留。
    #[test]
    fn builtin_upgrade_backs_up_unmarked_legacy() {
        let dir = std::env::temp_dir().join(format!("wte-skills-up-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        // 模拟旧版安装：无标记的 cpp_gui.md（内容是用户自定义改过的）
        std::fs::write(dir.join("cpp_gui.md"), "# 技能：旧版自定义 GUI\n我的自定义规则").unwrap();

        // 直接复用 ensure 的判定逻辑（不整体调用——ensure 用的是真实 app data 目录）
        let existing = std::fs::read_to_string(dir.join("cpp_gui.md")).unwrap();
        assert_eq!(existing_builtin_version(&existing), None);
        let needs_write = existing_builtin_version(&existing) != Some(BUILTIN_SKILL_VERSION);
        assert!(needs_write, "无标记旧文件必须触发升级");
        if needs_write {
            std::fs::copy(&dir.join("cpp_gui.md"), dir.join("cpp_gui.md.user-bak-1.md")).unwrap();
            std::fs::write(
                dir.join("cpp_gui.md"),
                format!("{}{}", builtin_marker(), "# 技能：新内置"),
            )
            .unwrap();
        }
        // 升级后：新文件带标记，备份里是用户的自定义内容
        assert_eq!(
            existing_builtin_version(&std::fs::read_to_string(dir.join("cpp_gui.md")).unwrap()),
            Some(BUILTIN_SKILL_VERSION)
        );
        assert!(std::fs::read_to_string(dir.join("cpp_gui.md.user-bak-1.md"))
            .unwrap()
            .contains("我的自定义规则"));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 当前版本标记的文件不重复覆盖（保留用户对内置技能的微调）。
    #[test]
    fn builtin_marker_version_parse() {
        assert_eq!(existing_builtin_version(&format!("{}正文", builtin_marker())), Some(BUILTIN_SKILL_VERSION));
        assert_eq!(existing_builtin_version("<!-- wte-builtin:v1 -->\n旧版"), Some(1));
        assert_eq!(existing_builtin_version("# 用户自定义技能\n无标记"), None);
        assert_eq!(existing_builtin_version(""), None);
    }

    /// 造一个内存技能包 zip：manifest.json + prompt.md + 额外 entries
    fn build_test_zip(dir: &std::path::Path, name: &str, extra: &[&str]) -> std::path::PathBuf {
        use std::io::Write;
        let path = dir.join(format!("{name}.zip"));
        let file = std::fs::File::create(&path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        let manifest = format!(
            r#"{{"id":"{name}","name":"测试技能 {name}","version":"1.0.0","description":"测试","language":"cpp"}}"#
        );
        zw.start_file("manifest.json", opts).unwrap();
        zw.write_all(manifest.as_bytes()).unwrap();
        zw.start_file("prompt.md", opts).unwrap();
        zw.write_all(b"# test prompt").unwrap();
        for e in extra {
            zw.start_file(*e, opts).unwrap();
            zw.write_all(b"evil").unwrap();
        }
        zw.finish().unwrap();
        path
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("webtoexe_skill_test_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn install_skill_package_ok() {
        ensure_default_skills();
        let tmp = temp_dir("ok");
        let zip_path = build_test_zip(&tmp, "test_pkg_ok", &[]);
        let meta = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(meta.name, "test_pkg_ok");
        assert_eq!(meta.title, "测试技能 test_pkg_ok");
        assert!(meta.packaged);
        // 解压到位且能被列表 / 读取命令发现
        let prompt = read_skill("test_pkg_ok".to_string()).await.unwrap();
        assert!(prompt.contains("test prompt"));
        let list = get_skills().await.unwrap();
        assert!(list.iter().any(|s| s.name == "test_pkg_ok" && s.packaged));
        // 清理
        uninstall_skill("test_pkg_ok".to_string()).await.unwrap();
        assert!(!skills_dir().join("test_pkg_ok").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn install_skill_package_rejects_path_traversal() {
        ensure_default_skills();
        let tmp = temp_dir("evil");
        // zip 内夹带 ../ 穿越条目：必须整体拒绝且不留残余目录
        let zip_path = build_test_zip(&tmp, "test_pkg_evil", &["../evil.md", "sub/../../evil2.md"]);
        let err = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap_err();
        assert_eq!(err.code, "SKILL_PKG_UNSAFE");
        assert!(!skills_dir().join("test_pkg_evil").exists());
        assert!(!skills_dir().join("evil.md").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 仿 Gitee 仓库 zip：所有文件套一层 my-skill-master/，须自动下钻找到技能根目录
    #[tokio::test]
    async fn install_skill_package_gitee_nested_prefix() {
        ensure_default_skills();
        use std::io::Write;
        let tmp = temp_dir("gitee_nested");
        let zip_path = tmp.join("my-skill-master.zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("my-skill-master/manifest.json", opts).unwrap();
            zw.write_all(
                r#"{"id":"my-skill","name":"我的技能","version":"1.0.0","description":"t","language":"cpp"}"#
                    .as_bytes(),
            )
            .unwrap();
            zw.start_file("my-skill-master/prompt.md", opts).unwrap();
            zw.write_all(b"# nested prompt").unwrap();
            zw.finish().unwrap();
        }
        let meta = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(meta.name, "my-skill");
        assert!(meta.packaged);
        let prompt = read_skill("my-skill".to_string()).await.unwrap();
        assert!(prompt.contains("nested prompt"));
        uninstall_skill("my-skill".to_string()).await.unwrap();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// Gitee 仓库只提交 prompt.md（无 manifest.json）：按目录名合成清单并补写落盘
    #[tokio::test]
    async fn install_skill_package_prompt_only_synthesizes_manifest() {
        ensure_default_skills();
        use std::io::Write;
        let tmp = temp_dir("prompt_only");
        let zip_path = tmp.join("cool-game-master.zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("cool-game-master/prompt.md", opts).unwrap();
            zw.write_all(b"# cool game rules").unwrap();
            zw.finish().unwrap();
        }
        let meta = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap();
        // -master 分支后缀被剥掉，且合成清单已补写，列表命令能发现这个技能
        assert_eq!(meta.name, "cool-game");
        let prompt = read_skill("cool-game".to_string()).await.unwrap();
        assert!(prompt.contains("cool game rules"));
        let list = get_skills().await.unwrap();
        assert!(list.iter().any(|s| s.name == "cool-game" && s.packaged));
        uninstall_skill("cool-game".to_string()).await.unwrap();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 合成清单的 id 归一化：剥分支后缀、非法字符转连字符、空名兜底
    #[test]
    fn synthesize_manifest_normalizes_id() {
        assert_eq!(synthesize_manifest("cool-game-master/").id, "cool-game");
        assert_eq!(synthesize_manifest("repo-main/").id, "repo");
        assert_eq!(synthesize_manifest("a b-master/").id, "a-b");
        assert_eq!(synthesize_manifest("").id, "gitee-skill");
    }

    /// 角色智能体字段兼容：旧技能包（无 role 字段）解析为空串；新技能包字段完整透传到 SkillMeta
    #[tokio::test]
    async fn role_fields_backward_compatible() {
        ensure_default_skills();
        use std::io::Write;
        let tmp = temp_dir("role");

        // 旧包：manifest 不含 role / workflow / success_metrics
        let old_zip = tmp.join("old-skill.zip");
        {
            let file = std::fs::File::create(&old_zip).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("manifest.json", opts).unwrap();
            zw.write_all(
                r#"{"id":"old-skill","name":"旧技能","version":"1","description":"","language":"cpp"}"#
                    .as_bytes(),
            )
            .unwrap();
            zw.start_file("prompt.md", opts).unwrap();
            zw.write_all(b"# old").unwrap();
            zw.finish().unwrap();
        }
        let meta = install_skill_package(old_zip.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(meta.role, "");
        assert_eq!(meta.workflow, "");
        assert_eq!(meta.success_metrics, "");

        // 新包：带完整角色字段
        let new_zip = tmp.join("role-skill.zip");
        {
            let file = std::fs::File::create(&new_zip).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("manifest.json", opts).unwrap();
            zw.write_all(
                r#"{"id":"role-skill","name":"角色技能","language":"cpp","role":"资深 C++ 工程师","workflow":"1.分析需求 -> 2.设计结构 -> 3.输出代码 -> 4.自查防秒退","success_metrics":"代码必须一次性编译通过"}"#
                    .as_bytes(),
            )
            .unwrap();
            zw.start_file("prompt.md", opts).unwrap();
            zw.write_all(b"# role rules").unwrap();
            zw.finish().unwrap();
        }
        let meta = install_skill_package(new_zip.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(meta.role, "资深 C++ 工程师");
        assert!(meta.workflow.contains("防秒退"));
        assert_eq!(meta.success_metrics, "代码必须一次性编译通过");
        // 列表命令也能读出角色字段
        let list = get_skills().await.unwrap();
        let found = list.iter().find(|s| s.name == "role-skill").unwrap();
        assert_eq!(found.role, "资深 C++ 工程师");
        assert_eq!(found.success_metrics, "代码必须一次性编译通过");

        uninstall_skill("old-skill".to_string()).await.unwrap();
        uninstall_skill("role-skill".to_string()).await.unwrap();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 联网实测（默认忽略）：cargo test --lib live_gitee -- --ignored --nocapture
    /// 对真实仓库 WebToExe/min-gw 跑一键安装：该仓库把 prompt.md / manifest.json
    /// 作为 4.6.1 发行版附件发布，应走「Release 附件」分支安装成功。
    #[tokio::test]
    #[ignore = "需要联网访问 Gitee"]
    async fn live_gitee_install_mingw_repo() {
        let meta = install_skill_from_gitee("WebToExe".to_string(), "min-gw".to_string())
            .await
            .expect("从 WebToExe/min-gw 安装技能失败");
        println!(
            "✅ 安装成功：{} -> skills/{}（v{}）",
            meta.title, meta.name, meta.version
        );
        assert_eq!(meta.name, "gitee_test_hitmouse");
        let dir = skills_dir().join("gitee_test_hitmouse");
        assert!(dir.join("prompt.md").exists(), "prompt.md 未落盘");
        assert!(dir.join("manifest.json").exists(), "manifest.json 未落盘");
        uninstall_skill(meta.name).await.unwrap();
    }

    /// 联网实测（默认忽略）：搜索 API 连通性（匿名被限流返回空列表也算链路正常）
    #[tokio::test]
    #[ignore = "需要联网访问 Gitee"]
    async fn live_gitee_search() {
        let r = search_gitee_skills("WebToExe-Skill".to_string()).await;
        assert!(r.is_ok(), "搜索请求失败：{:?}", r.err());
        println!("搜索返回 {} 条结果", r.unwrap().len());
    }

    #[tokio::test]
    async fn install_skill_package_rejects_missing_prompt() {
        ensure_default_skills();
        use std::io::Write;
        let tmp = temp_dir("noprompt");
        let zip_path = tmp.join("noprompt.zip");
        let file = std::fs::File::create(&zip_path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zw.start_file("manifest.json", opts).unwrap();
        zw.write_all(br#"{"id":"test_pkg_noprompt","name":"x","version":"1","description":"","language":"cpp"}"#)
            .unwrap();
        zw.finish().unwrap();
        let err = install_skill_package(zip_path.to_string_lossy().to_string())
            .await
            .unwrap_err();
        assert_eq!(err.code, "SKILL_PKG_INVALID");
        assert!(!skills_dir().join("test_pkg_noprompt").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn uninstall_builtin_rejected() {
        let err = uninstall_skill("cpp_console".to_string()).await.unwrap_err();
        assert_eq!(err.code, "SKILL_BUILTIN");
        let err = uninstall_skill("../etc".to_string()).await.unwrap_err();
        assert_eq!(err.code, "SKILL_INVALID");
    }
}
