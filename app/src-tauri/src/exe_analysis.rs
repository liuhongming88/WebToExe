//! EXE 解析：文件哈希、版本资源、依赖 DLL（Import Table）与架构判定。
//!
//! 用 pelite 直接解析 PE 头：先按 PE32+ 解析，失败再按 PE32 解析，
//! 从而同时支持 x86 / x64 程序；版本信息从资源目录的 VERSIONINFO 读取。

use crate::error::AppError;
use md5::Md5;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::Path;

/// 解析结果：直接返回给前端展示，字段全部 camelCase 便于 TS 使用。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionFields {
    pub company_name: String,
    pub product_name: String,
    pub file_description: String,
    pub file_version: String,
    pub product_version: String,
    pub original_filename: String,
    pub legal_copyright: String,
    pub internal_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExeInfo {
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub md5: String,
    pub sha256: String,
    /// "x64" 或 "x86"
    pub arch: String,
    /// 依赖的 DLL（Import Table），已按名称排序
    pub dlls: Vec<String>,
    pub version: VersionFields,
}

/// 读取并解析一个 PE 文件（exe / dll 均可）。
pub fn analyze(file_path: &str) -> Result<ExeInfo, AppError> {
    let path = Path::new(file_path);
    if !path.is_file() {
        return Err(AppError::new(
            "EXE_NOT_FOUND",
            format!("文件不存在或不可读：{file_path}"),
        ));
    }
    let bytes = std::fs::read(path)
        .map_err(|e| AppError::new("EXE_READ_FAILED", format!("读取文件失败：{e}")))?;
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| file_path.to_string());

    let md5 = hex(Md5::digest(&bytes));
    let sha256 = hex(Sha256::digest(&bytes));

    let (arch, dlls, version) = parse_pe(&bytes)?;

    Ok(ExeInfo {
        path: file_path.to_string(),
        file_name,
        size_bytes: bytes.len() as u64,
        md5,
        sha256,
        arch,
        dlls,
        version,
    })
}

fn parse_pe(bytes: &[u8]) -> Result<(String, Vec<String>, VersionFields), AppError> {
    if let Ok(pe) = pelite::pe64::PeFile::from_bytes(bytes) {
        return Ok(("x64".to_string(), dlls64(pe), version64(pe)));
    }
    if let Ok(pe) = pelite::pe32::PeFile::from_bytes(bytes) {
        return Ok(("x86".to_string(), dlls32(pe), version32(pe)));
    }
    Err(AppError::new(
        "EXE_BAD_PE",
        "不是有效的 Windows PE 文件（无法按 PE32 / PE32+ 解析）",
    ))
}

/// 判断 PE 是否 GUI 子系统（IMAGE_SUBSYSTEM_WINDOWS_GUI=2）。
///
/// GUI 程序（Trae、各种桌面客户端）无法作为命令行工具调用——即使带 `--help` 也是
/// 弹出窗口而非 stdout 输出。因此搜索封装时应拦截并标记「No CLI」，避免装完点运行才报错。
/// 返回 `true` = GUI（应拦截）；`false` = console / 非 PE / 无法判定（保守放行，交给 --help 探测）。
pub fn is_gui_subsystem(file_path: &str) -> bool {
    let Ok(bytes) = std::fs::read(file_path) else {
        return false;
    };
    if let Ok(pe) = pelite::pe64::PeFile::from_bytes(&bytes) {
        use pelite::pe64::Pe;
        return pe.optional_header().Subsystem == pelite::image::IMAGE_SUBSYSTEM_WINDOWS_GUI;
    }
    if let Ok(pe) = pelite::pe32::PeFile::from_bytes(&bytes) {
        use pelite::pe32::Pe;
        return pe.optional_header().Subsystem == pelite::image::IMAGE_SUBSYSTEM_WINDOWS_GUI;
    }
    false
}

/// 读取 Import Table 中的 DLL 名（去重 + 排序；表格损坏时返回空）。
macro_rules! read_dlls {
    ($pe:expr) => {{
        let mut list: Vec<String> = Vec::new();
        if let Ok(imports) = $pe.imports() {
            for desc in imports {
                if let Ok(name) = desc.dll_name() {
                    if let Ok(text) = name.to_str() {
                        let lower = text.to_ascii_lowercase();
                        if !list.contains(&lower) {
                            list.push(lower);
                        }
                    }
                }
            }
        }
        list.sort();
        list
    }};
}

fn dlls64(pe: pelite::pe64::PeFile<'_>) -> Vec<String> {
    use pelite::pe64::Pe;
    read_dlls!(pe)
}

fn dlls32(pe: pelite::pe32::PeFile<'_>) -> Vec<String> {
    use pelite::pe32::Pe;
    read_dlls!(pe)
}

/// 读取 VERSIONINFO 资源里的常用字符串（公司名、产品名、版本等）。
macro_rules! read_version {
    ($pe:expr) => {{
        let mut v = VersionFields::default();
        if let Ok(res) = $pe.resources() {
            if let Ok(info) = res.version_info() {
                for (_, strings) in info.file_info().strings {
                    for (key, value) in strings {
                        let slot = match key.as_str() {
                            "CompanyName" => Some(&mut v.company_name),
                            "ProductName" => Some(&mut v.product_name),
                            "FileDescription" => Some(&mut v.file_description),
                            "FileVersion" => Some(&mut v.file_version),
                            "ProductVersion" => Some(&mut v.product_version),
                            "OriginalFilename" => Some(&mut v.original_filename),
                            "LegalCopyright" => Some(&mut v.legal_copyright),
                            "InternalName" => Some(&mut v.internal_name),
                            _ => None,
                        };
                        if let Some(slot) = slot {
                            if slot.is_empty() {
                                *slot = value;
                            }
                        }
                    }
                }
            }
        }
        v
    }};
}

fn version64(pe: pelite::pe64::PeFile<'_>) -> VersionFields {
    use pelite::pe64::Pe;
    read_version!(pe)
}

fn version32(pe: pelite::pe32::PeFile<'_>) -> VersionFields {
    use pelite::pe32::Pe;
    read_version!(pe)
}

fn hex(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 用当前测试进程自身的 EXE 验证 Import Table 解析（真实 PE32+ 文件）。
    #[test]
    fn reads_import_table_from_current_exe() {
        let exe = std::env::current_exe().expect("获取测试进程 EXE 路径失败");
        let info = analyze(exe.to_str().unwrap()).expect("解析当前 EXE 失败");
        println!("file = {} ({} bytes)", info.file_name, info.size_bytes);
        println!("arch = {}", info.arch);
        println!("md5 = {}", info.md5);
        println!("sha256 = {}", info.sha256);
        println!("imports = {:#?}", info.dlls);

        assert_eq!(info.arch, "x64");
        assert_eq!(info.md5.len(), 32);
        assert_eq!(info.sha256.len(), 64);
        assert!(!info.dlls.is_empty(), "Import Table 不应为空");
        assert!(
            info.dlls.iter().any(|d| d.ends_with(".dll")),
            "依赖列表里应包含 DLL"
        );
    }

    /// 用系统自带的 notepad.exe 验证 VERSIONINFO 版本资源解析（当前测试 EXE 没有版本资源）。
    #[test]
    fn reads_version_info_from_system_exe() {
        let path = r"C:\Windows\System32\notepad.exe";
        if !Path::new(path).is_file() {
            return; // 非 Windows 或系统文件缺失时跳过
        }
        let info = analyze(path).expect("解析 notepad.exe 失败");
        println!("notepad arch = {}", info.arch);
        println!("notepad version = {:#?}", info.version);
        println!("notepad imports = {:#?}", info.dlls);
        assert_eq!(info.arch, "x64");
        assert!(!info.dlls.is_empty());
        assert!(
            !info.version.company_name.is_empty()
                || !info.version.product_name.is_empty()
                || !info.version.file_description.is_empty(),
            "VERSIONINFO 至少应解析出一项字符串"
        );
    }

    /// 非 PE 文件必须给出明确错误码，而不是 panic。
    #[test]
    fn rejects_non_pe_file() {
        let dir = std::env::temp_dir().join("webtoexe_exe_probe");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("not-pe.txt");
        std::fs::write(&p, b"hello world").unwrap();
        let err = analyze(p.to_str().unwrap()).unwrap_err();
        assert_eq!(err.code, "EXE_BAD_PE");
        let _ = std::fs::remove_file(&p);
    }

    /// GUI/console 子系统识别：notepad.exe（GUI）应判 No CLI，cmd.exe（console）应放行。
    #[test]
    fn detects_gui_vs_console_subsystem() {
        let gui = r"C:\Windows\System32\notepad.exe";
        if Path::new(gui).is_file() {
            assert!(
                is_gui_subsystem(gui),
                "notepad.exe 应为 GUI 子系统（No CLI）"
            );
        }
        let console = r"C:\Windows\System32\cmd.exe";
        if Path::new(console).is_file() {
            assert!(
                !is_gui_subsystem(console),
                "cmd.exe 应为 console 子系统（可作命令行工具）"
            );
        }
    }
}
