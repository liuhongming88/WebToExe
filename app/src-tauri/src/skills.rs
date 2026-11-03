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
}

/// 技能包清单（zip 根部的 manifest.json）
#[derive(Debug, serde::Deserialize)]
pub struct SkillManifest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_language")]
    pub language: String,
}

fn default_language() -> String {
    "cpp".to_string()
}

/// 技能 id 白名单：仅字母数字 / _ / -，杜绝路径穿越与怪异目录名
fn valid_skill_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-')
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
const BUILTIN_SKILLS: [&str; 5] = ["cpp_console", "cpp_gui", "cpp_qt", "python", "mobile_web"];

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
        ("cpp_qt.md", CPP_QT_MD),
        ("python.md", PYTHON_MD),
        ("mobile_web.md", MOBILE_WEB_MD),
    ] {
        let path = dir.join(file);
        if !path.exists() {
            let _ = std::fs::write(path, body);
        }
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
/// 允许包外多一层目录前缀（如 myskill/manifest.json）。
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

    // 找 manifest.json 的最短目录前缀（兼容 zip 根直出 / 单层目录包裹两种打包方式）
    let mut prefix: Option<String> = None;
    for i in 0..zip.len() {
        let entry = zip
            .by_index(i)
            .map_err(|e| AppError::new("SKILL_PKG_INVALID", e.to_string()))?;
        let name = entry.name().replace('\\', "/");
        if name.ends_with("manifest.json") {
            let p = name[..name.len() - "manifest.json".len()].to_string();
            if prefix.as_deref().map_or(true, |cur| p.len() < cur.len()) {
                prefix = Some(p);
            }
        }
    }
    let prefix = prefix
        .ok_or_else(|| AppError::new("SKILL_PKG_INVALID", "技能包缺少 manifest.json"))?;

    // 读取并校验 manifest
    let manifest: SkillManifest = {
        let mut entry = zip
            .by_name(&format!("{prefix}manifest.json"))
            .map_err(|_| AppError::new("SKILL_PKG_INVALID", "技能包缺少 manifest.json"))?;
        let mut body = String::new();
        entry
            .read_to_string(&mut body)
            .map_err(|e| AppError::new("SKILL_PKG_INVALID", format!("manifest.json 读取失败：{e}")))?;
        serde_json::from_str(&body)
            .map_err(|e| AppError::new("SKILL_PKG_INVALID", format!("manifest.json 解析失败：{e}")))?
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

    Ok(SkillMeta {
        name: manifest.id,
        title: manifest.name,
        bytes: prompt_bytes,
        language: normalize_language(&manifest.language),
        description: manifest.description,
        version: manifest.version,
        packaged: true,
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
        assert!(MOBILE_WEB_MD.contains("viewport"));
        assert!(MOBILE_WEB_MD.contains("index.html"));
        assert_eq!(normalize_language("mobile_web"), "html");
        assert_eq!(normalize_language("python"), "python");
        assert_eq!(normalize_language("cpp_gui"), "cpp");
    }

    #[test]
    fn default_skills_written_once() {
        ensure_default_skills();
        let dir = skills_dir();
        assert!(dir.join("cpp_console.md").exists());
        assert!(dir.join("cpp_gui.md").exists());
        assert!(dir.join("python.md").exists());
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
