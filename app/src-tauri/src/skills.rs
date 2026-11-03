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
}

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
"#;

const CPP_GUI_MD: &str = r#"# 技能：C++ Win32 原生 GUI（cpp_gui）

你正在编写一个 Windows 桌面 GUI 程序，使用 MinGW-w64 (g++ 13.2.0) 编译，链接时平台会自动追加 -mwindows（隐藏控制台黑框）。

## 硬性约束
1. 只允许使用纯 Win32 API（#include <windows.h>），禁止 Qt/MFC/wxWidgets 等第三方框架。
2. 入口函数必须是：
   int WINAPI WinMain(HINSTANCE hInst, HINSTANCE hPrev, LPSTR lpCmdLine, int nCmdShow)
3. 在 #include <windows.h> 之前加 #define WIN32_LEAN_AND_MEAN，避免宏冲突。
4. 使用 CreateWindowEx 创建窗口、标准消息循环（GetMessage/TranslateMessage/DispatchMessage），
   窗口过程用 LRESULT CALLBACK WndProc(HWND, UINT, WPARAM, LPARAM)。
5. 窗口必须能正常关闭：处理 WM_DESTROY 并调用 PostQuitMessage(0)，严禁关不掉的窗口。
6. 代码必须完整放在 ```cpp 代码块中，严禁截断；单文件即可，不要拆多文件。
7. 严禁使用 MSVC 独有的扩展语法（如 #pragma comment(lib,...) 之外的专有特性）。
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
"#;

fn skills_dir() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("skills")
}

/// 启动时确保技能目录存在并写入内置技能（已存在则不覆盖，允许用户自定义修改）。
pub fn ensure_default_skills() {
    let dir = skills_dir();
    let _ = std::fs::create_dir_all(&dir);
    for (file, body) in [
        ("cpp_console.md", CPP_CONSOLE_MD),
        ("cpp_gui.md", CPP_GUI_MD),
        ("python.md", PYTHON_MD),
    ] {
        let path = dir.join(file);
        if !path.exists() {
            let _ = std::fs::write(path, body);
        }
    }
}

/// 列出技能目录下全部 .md 技能（按文件名排序）。
#[tauri::command]
pub async fn get_skills() -> Result<Vec<SkillMeta>, crate::error::AppError> {
    ensure_default_skills();
    let dir = skills_dir();
    let mut out: Vec<SkillMeta> = Vec::new();
    let rd = std::fs::read_dir(&dir)
        .map_err(|e| crate::error::AppError::internal().with_detail(e.to_string()))?;
    for ent in rd.flatten() {
        let path = ent.path();
        if path.extension().and_then(|s| s.to_str()) != Some("md") {
            continue;
        }
        let name = match path.file_stem().and_then(|s| s.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let body = std::fs::read_to_string(&path).unwrap_or_default();
        let title = body
            .lines()
            .find(|l| l.trim_start().starts_with('#'))
            .map(|l| l.trim_start().trim_start_matches('#').trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| name.clone());
        let language = if name.starts_with("python") {
            "python".to_string()
        } else {
            "cpp".to_string()
        };
        out.push(SkillMeta {
            name,
            title,
            bytes: body.len(),
            language,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// 读取单个技能 md 的全文（防路径穿越：只允许纯文件名）。
#[tauri::command]
pub async fn read_skill(name: String) -> Result<String, crate::error::AppError> {
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-')
    {
        return Err(crate::error::AppError::new("SKILL_INVALID", "非法的技能名"));
    }
    let path = skills_dir().join(format!("{name}.md"));
    let body = std::fs::read_to_string(&path).map_err(|_| {
        crate::error::AppError::new("SKILL_NOT_FOUND", format!("技能 {name} 不存在"))
    })?;
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_skills_have_key_rules() {
        assert!(CPP_CONSOLE_MD.contains("int main()"));
        assert!(CPP_CONSOLE_MD.contains("严禁秒退"));
        assert!(CPP_GUI_MD.contains("WinMain"));
        assert!(CPP_GUI_MD.contains("-mwindows"));
        assert!(CPP_GUI_MD.contains("WIN32_LEAN_AND_MEAN"));
        assert!(PYTHON_MD.contains("PyInstaller"));
        assert!(PYTHON_MD.contains("src/main.py"));
    }

    #[test]
    fn default_skills_written_once() {
        ensure_default_skills();
        let dir = skills_dir();
        assert!(dir.join("cpp_console.md").exists());
        assert!(dir.join("cpp_gui.md").exists());
        assert!(dir.join("python.md").exists());
    }
}
