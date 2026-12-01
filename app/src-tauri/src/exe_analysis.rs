//! PE 子系统判定：区分 GUI 程序与命令行工具。
//!
//! 用 pelite 直接解析 PE 头（PE32+ / PE32 均可），只读取 Subsystem 字段。

/// 判断 PE 是否 GUI 子系统（IMAGE_SUBSYSTEM_WINDOWS_GUI=2）。
///
/// GUI 程序（Trae、各种桌面客户端）无法作为命令行工具调用——即使带 `--help` 也是
/// 弹出窗口而非 stdout 输出。因此搜索封装时应拦截并标记「No CLI」，避免装完点运行才报错。
/// 返回 `true` = GUI（应拦截）；`false` = console / 非 PE / 无法判定（保守放行，交给 --help 探测）。
pub fn is_gui_subsystem(file_path: &str) -> bool {
    use std::io::Read;
    // 只读文件头：Subsystem 字段位于 PE optional header（前 ~0x200 字节），
    // 读前 64KB 足够 pelite 解析。旧逻辑 std::fs::read 把上百 MB 的安装包整份读进内存，
    // 对大文件会造成明显的内存峰值。
    const HEAD_LIMIT: u64 = 64 * 1024;
    let Ok(f) = std::fs::File::open(file_path) else {
        return false;
    };
    let mut bytes = Vec::new();
    if f.take(HEAD_LIMIT).read_to_end(&mut bytes).is_err() {
        return false;
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    /// GUI/console 子系统识别：notepad.exe（GUI）应判 No CLI，cmd.exe（console）应放行。
    #[test]
    fn detects_gui_vs_console_subsystem() {
        let gui = r"C:\Windows\System32\notepad.exe";
        if std::path::Path::new(gui).is_file() {
            assert!(
                is_gui_subsystem(gui),
                "notepad.exe 应为 GUI 子系统（No CLI）"
            );
        }
        let console = r"C:\Windows\System32\cmd.exe";
        if std::path::Path::new(console).is_file() {
            assert!(
                !is_gui_subsystem(console),
                "cmd.exe 应为 console 子系统（可作命令行工具）"
            );
        }
    }
}
