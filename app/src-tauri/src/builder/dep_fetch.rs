//! 依赖自寻址：编译缺头文件时，平台自动「问 AI 要直链 → 下载 → 解压 → 定位头文件」。
//!
//! 背景：g++ 报 `fatal error: whisper.h: No such file or directory` 时，传统流水线只能判失败。
//! 本模块把「缺什么头文件」变成一次可自愈的寻址：
//! 1. [`parse_missing_headers`] 从 stderr 抠出缺失头文件名（去重，最多 4 个）；
//! 2. [`resolve_dep`] 先查本地缓存 `toolchains/<头文件去扩展名>/`，命中直接返回；
//! 3. 未命中则让副大脑（[`crate::bootstrap::bootstrap_ask_ai`]）只回一个 JSON：`{name,url,kind}`；
//! 4. URL 必须 https 且域名在白名单内；下载限 200 MiB（Content-Length 与实际字节双重把关）；
//! 5. 仅支持 zip，解压时防 Zip Slip，落到 `toolchains/<stem>/`；
//! 6. 递归定位头文件（深度 ≤12、最多扫 20000 条目），把所在目录作为 `-I` 交回编译器。
//!
//! 授权语义：前端 `EnvDeployModal` 就是授权 UI（用户点「授权下载并部署」即视为同意），
//! 因此命令层 `install_missing_env` 直接执行下载，用 `env://install-progress` 回传进度，
//! 成功后由 [`resolve_dep_authorized`] 写一份环境索引（include/lib 绝对路径，见 [`EnvIndex`]）。
//!
//! 安全下载（白名单 / 200 MiB / 防 Zip Slip）与网络/AI 交互拆成小函数
//! （`ask_ai_for_dep` / `parse_ai_advice` / `download_zip` / `validate_download_url`），
//! 便于将来 mock 与集成测试。

use crate::error::AppError;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Component, Path, PathBuf};

/// 一次成功寻址的结果
#[derive(Debug, Clone)]
pub struct FetchedDep {
    /// 应作为 -I 加入编译的目录（头文件所在目录）
    pub include_dir: PathBuf,
    /// 实际定位到的头文件完整路径
    pub header_path: PathBuf,
}

/// 环境索引记录：某个依赖库安装后，其 include / lib 目录的**绝对路径**。
///
/// 落盘到 `%APPDATA%/WebToExeLhm/env-index.json`，供后续构建直接读取复用，
/// 而不必重新问 AI 要直链或重复下载。由 [`resolve_dep_authorized`] 在解压成功后写入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvIndex {
    /// 库名（前端 `install_missing_env` 传入的 libName，如 `whisper.cpp`）
    pub lib: String,
    /// 触发安装的缺失头文件名（如 `whisper.h`）
    pub header: String,
    /// include 目录（供编译拼 `-I`），绝对路径
    pub include: PathBuf,
    /// 库文件目录（`.a`/`.lib`/`.dll` 所在），纯头文件库为 None
    pub lib_dir: Option<PathBuf>,
    /// 安装完成时间（Unix 毫秒）
    pub installed_at: i64,
}

/// 环境索引文件路径：`%APPDATA%/WebToExeLhm/env-index.json`。
pub fn env_index_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("env-index.json")
}

/// 读取全部环境索引；文件缺失或损坏时返回空列表，绝不 panic。
pub fn load_env_index() -> Vec<EnvIndex> {
    load_env_index_from(&env_index_path())
}

fn load_env_index_from(path: &Path) -> Vec<EnvIndex> {
    #[derive(Deserialize)]
    struct Wrap {
        libs: Vec<EnvIndex>,
    }
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Wrap>(&text)
        .map(|w| w.libs)
        .unwrap_or_default()
}

/// 保存全部环境索引（覆盖写；先写临时文件再改名，避免半截 JSON）。
pub fn save_env_index(libs: &[EnvIndex]) -> Result<(), AppError> {
    save_env_index_to(&env_index_path(), libs)
}

fn save_env_index_to(path: &Path, libs: &[EnvIndex]) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let text = serde_json::to_string_pretty(&serde_json::json!({ "libs": libs }))
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::rename(&tmp, path)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(())
}

/// 按库名写入（upsert）一条环境索引；已存在同 lib（大小写不敏感）则覆盖。
pub fn upsert_env_index(entry: EnvIndex) -> Result<(), AppError> {
    let mut libs = load_env_index();
    if let Some(existing) = libs
        .iter_mut()
        .find(|l| l.lib.eq_ignore_ascii_case(&entry.lib))
    {
        *existing = entry;
    } else {
        libs.push(entry);
    }
    save_env_index(&libs)
}

/// 按库名查环境索引（大小写不敏感）。
pub fn find_env_index(lib: &str) -> Option<EnvIndex> {
    load_env_index()
        .into_iter()
        .find(|l| l.lib.eq_ignore_ascii_case(lib))
}

/// 条目是否仍然可用：include 存在、lib_dir（若有）存在，
/// 且没有落在 licenses / 工具链安装目录这类「伪库」路径里。
fn env_index_entry_valid(e: &EnvIndex) -> bool {
    if !e.include.is_dir() {
        return false;
    }
    if let Some(d) = &e.lib_dir {
        if !d.is_dir() {
            return false;
        }
        let p = d.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        if p.contains("/licenses/") || p.contains("/license/") || p.ends_with("/licenses") {
            return false;
        }
        if looks_like_toolchain(d) {
            return false;
        }
    }
    !is_license_like_file(&e.lib.to_ascii_lowercase())
}

/// 过滤出仍然可用的条目（纯函数，便于测试）。
pub fn sanitize_env_index_list(libs: Vec<EnvIndex>) -> Vec<EnvIndex> {
    libs.into_iter().filter(|e| env_index_entry_valid(e)).collect()
}

/// 启动自检：清洗 `env-index.json` 里失效 / 非法的条目（目录已删除、
/// 指向 licenses、或指向工具链安装根）。返回剔除条数。
pub fn sanitize_env_index() -> usize {
    let path = env_index_path();
    if !path.is_file() {
        return 0;
    }
    let libs = load_env_index_from(&path);
    let before = libs.len();
    let kept = sanitize_env_index_list(libs);
    let removed = before - kept.len();
    if removed > 0 {
        if kept.is_empty() {
            let _ = std::fs::remove_file(&path);
        } else {
            let _ = save_env_index_to(&path, &kept);
        }
    }
    removed
}

/// 单次下载上限：200 MiB。绿色包（源码包 / 头文件包）足够，再大必是异常。
const MAX_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;
/// 解压后总字节上限：防高压缩比的解压炸弹。
const MAX_EXTRACT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// 递归定位的最大目录深度与最多扫描条目数（同样是防炸弹包）。
const MAX_SCAN_DEPTH: usize = 12;
const MAX_SCAN_ENTRIES: usize = 20_000;
/// 单次最多取 4 个缺失头文件，避免把一串系统头噪声全部当成下载目标。
const MAX_MISSING_HEADERS: usize = 4;

/// 允许的下载域名白名单。
///
/// 匹配规则（见 [`host_allowed`]）：**完全相同**，或以 `.<白名单域名>` 结尾（点边界）。
/// 因此 `objects.githubusercontent.com`（精确项）通过，`cdn.github.com` 通过，
/// 但 `evilgithub.com`、`github.com.evil.com` 一律拒绝。
const ALLOWED_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "raw.githubusercontent.com",
    "gitee.com",
    "huggingface.co",
    "hf-mirror.com",
    "sourceforge.net",
];

/// 工具链根目录：`%APPDATA%/WebToExeLhm/toolchains`。
pub fn toolchains_root() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("toolchains")
}

// ---------- 1. stderr 解析 ----------

/// 从 g++ stderr 解析缺失头文件名。
///
/// 支持：
/// - `fatal error: whisper.h: No such file or directory`
/// - `fatal error: some/path/whisper.h: No such file or directory`（只取文件名部分）
/// - `fatal error: "whisper.h": No such file`（带引号 / 省略 or directory）
///
/// 去重（Windows 文件名大小写不敏感），忽略空结果，最多返回 [`MAX_MISSING_HEADERS`] 个。
pub fn parse_missing_headers(stderr: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in stderr.lines() {
        if out.len() >= MAX_MISSING_HEADERS {
            break;
        }
        // `No such file or directory` 与 `No such file` 都包含 `No such file`
        let Some(marker) = line.find("No such file") else {
            continue;
        };
        let head = &line[..marker];
        // 只认编译器错误行；rfind 命中 `fatal error:` 里的 `error:`
        let Some(epos) = head.rfind("error:") else {
            continue;
        };
        let raw = head[epos + "error:".len()..]
            .trim()
            .trim_end_matches(':') // `whisper.h:` → `whisper.h`
            .trim()
            .trim_matches('"') // `"whisper.h"` → whisper.h
            .trim_matches('\'')
            .trim();
        if raw.is_empty() {
            continue;
        }
        let file = header_file_name(raw);
        if file.is_empty() || out.iter().any(|x| x.eq_ignore_ascii_case(file)) {
            continue;
        }
        out.push(file.to_string());
    }
    out
}

/// 取路径的文件名部分（兼容 `/` 与 `\`）。
fn header_file_name(header: &str) -> &str {
    header
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(header)
        .trim()
}

/// 头文件去扩展名并做文件系统安全化：`whisper.h` → `whisper`，`foo bar.h` → `foo_bar`。
fn header_stem(header: &str) -> Option<String> {
    let file = header_file_name(header);
    if file.is_empty() {
        return None;
    }
    let stem = file.rsplit_once('.').map(|(s, _)| s).unwrap_or(file);
    let safe: String = stem
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let safe = safe.trim_matches('.').to_string();
    Some(if safe.is_empty() {
        "dep".to_string()
    } else {
        safe
    })
}

// ---------- 2. 缓存探测与头文件定位 ----------

/// 缓存命中：`root/<头文件去扩展名>/` 下已能定位到该头文件。
///
/// 抽成独立函数（root 可注入），使缓存逻辑能在不访问真实 %APPDATA%、不触网的情况下单测。
fn find_cached_in(root: &Path, header: &str) -> Option<FetchedDep> {
    let file = header_file_name(header);
    let stem = header_stem(file)?;
    let dir = root.join(stem);
    if !dir.is_dir() {
        return None;
    }
    let header_path = locate_header(&dir, file)?;
    let include_dir = header_path.parent()?.to_path_buf();
    Some(FetchedDep {
        include_dir,
        header_path,
    })
}

/// 在 `root` 下递归查找文件名精确匹配（Windows 大小写不敏感）的头文件。
///
/// 限制：目录深度 ≤ [`MAX_SCAN_DEPTH`]，最多扫描 [`MAX_SCAN_ENTRIES`] 个条目，
/// 防止恶意/异常压缩包把磁盘遍历拖死。
pub fn locate_header(root: &Path, name: &str) -> Option<PathBuf> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    let mut scanned = 0usize;
    locate_header_inner(root, name, 0, &mut scanned)
}

fn locate_header_inner(
    dir: &Path,
    name: &str,
    depth: usize,
    scanned: &mut usize,
) -> Option<PathBuf> {
    if depth > MAX_SCAN_DEPTH || *scanned >= MAX_SCAN_ENTRIES {
        return None;
    }
    let rd = std::fs::read_dir(dir).ok()?;
    let mut subdirs: Vec<PathBuf> = Vec::new();
    for entry in rd.flatten() {
        if *scanned >= MAX_SCAN_ENTRIES {
            break;
        }
        *scanned += 1;
        let path = entry.path();
        match entry.file_type() {
            Ok(ft) if ft.is_file() => {
                let hit = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map_or(false, |n| n.eq_ignore_ascii_case(name));
                if hit {
                    return Some(path);
                }
            }
            Ok(ft) if ft.is_dir() => subdirs.push(path),
            // 符号链接等一律不跟随
            _ => {}
        }
    }
    for sub in subdirs {
        if let Some(found) = locate_header_inner(&sub, name, depth + 1, scanned) {
            return Some(found);
        }
    }
    None
}

// ---------- 3. 已部署第三方库的主动 -I / -L / -l 预注入 ----------

/// 提取源码中所有 `#include` 的头文件名（`<x.h>` 或 `"x.h"`，剥路径只取文件名，大小写不敏感去重）。
pub fn extract_included_headers(code: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in code.lines() {
        let t = line.trim();
        let Some(rest) = t.strip_prefix("#include") else {
            continue;
        };
        let rest = rest.trim();
        let name = if let Some(r) = rest.strip_prefix('<') {
            r.split('>').next()
        } else if let Some(r) = rest.strip_prefix('"') {
            r.split('"').next()
        } else {
            None
        };
        let Some(name) = name else { continue };
        // 取文件名部分（`opencv2/core.hpp` → `core.hpp`）
        let file = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
        if file.is_empty() || !file.contains('.') {
            continue;
        }
        if !out.iter().any(|x| x.eq_ignore_ascii_case(file)) {
            out.push(file.to_string());
        }
    }
    out
}

/// 非代码目录（许可证 / 文档 / 示例 / 测试 / 包管理元数据）。
///
/// 这些目录里没有可链接产物，反而常混入 `direct-x-COPYING.lib` 这类文本文件；
/// 一旦被当作库文件塞进链接参数，g++ 直接报 `file not recognized`。
fn is_non_code_dir(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "licenses"
            | "license"
            | "copying"
            | "docs"
            | "doc"
            | "share"
            | "man"
            | "examples"
            | "example"
            | "samples"
            | "sample"
            | "tests"
            | "test"
            | "benchmarks"
            | "cmake"
            | ".git"
            | ".github"
    )
}

/// 文件名带许可证 / 说明字样的「伪库文件」一律拒绝（大小写不敏感）。
fn is_license_like_file(lower_name: &str) -> bool {
    [
        "copying",
        "license",
        "licence",
        "readme",
        "authors",
        "changelog",
        "notice",
        "patents",
    ]
    .iter()
    .any(|k| lower_name.contains(k))
}

/// 判断目录是否是编译器工具链安装根（含 bin/g++.exe 或 x86_64-w64-mingw32 布局）。
/// 工具链自带的 include/ 与 lib/ 绝不能当作「已部署第三方库」，否则 Hello World
/// 也会因为 `<bits/stdc++.h>` 命中而把整棵 MinGW lib 目录塞成 `-lbz2` 之类的参数。
fn looks_like_toolchain(p: &Path) -> bool {
    p.join("bin").join("g++.exe").is_file()
        || p.join("bin").join("gcc.exe").is_file()
        || p.join("x86_64-w64-mingw32").is_dir()
        // Android SDK / NDK 布局（toolchains/android 等）：不是「已部署第三方库」，
        // 递归扫描它既慢又会捞到一堆与 MinGW 无关的 .a
        || p.join("source.properties").is_file()
        || p.join("ndk-build.cmd").is_file()
        || p.join("toolchains").join("llvm").is_dir()
}

/// 库名必须与源码 `#include` 的头文件名同名或互为子串（长度 ≥ 3）才算「被代码明确引用」。
/// 这是 `-l` 参数的白名单校验：没有在代码里出现过的库，绝不自动追加。
fn link_name_matches_headers(name: &str, headers: &[String]) -> bool {
    let n = name.to_ascii_lowercase();
    if n.len() < 3 {
        return false;
    }
    headers.iter().any(|h| {
        let stem = h
            .rsplit_once('.')
            .map(|(s, _)| s)
            .unwrap_or(h)
            .to_ascii_lowercase();
        stem.len() >= 3 && (stem.contains(&n) || n.contains(&stem))
    })
}

/// 有界递归收集一个已部署库目录内的「头文件目录」与「库文件」。
/// - header_dirs：含 .h/.hpp 的目录（作为 -I 候选）
/// - lib_files：**.a / .dll.a** 文件（`.lib` 是 MSVC 格式，MinGW g++ 无法识别，一律不收）
fn collect_deployed_content(dir: &Path, depth: usize, scanned: &mut usize,
    header_dirs: &mut Vec<PathBuf>, lib_files: &mut Vec<PathBuf>) {
    if depth > MAX_SCAN_DEPTH || *scanned >= MAX_SCAN_ENTRIES {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut subdirs: Vec<PathBuf> = Vec::new();
    let mut has_header = false;
    for entry in rd.flatten() {
        if *scanned >= MAX_SCAN_ENTRIES {
            break;
        }
        *scanned += 1;
        let path = entry.path();
        match entry.file_type() {
            Ok(ft) if ft.is_file() => {
                let lower = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase();
                if lower.ends_with(".h") || lower.ends_with(".hpp") {
                    has_header = true;
                } else if lower.ends_with(".a") && !is_license_like_file(&lower) {
                    // 只收 MinGW 的 .a / .dll.a；`.lib`（MSVC）与 COPYING 之类伪库一律丢弃
                    lib_files.push(path);
                }
            }
            Ok(ft) if ft.is_dir() => {
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
                // licenses / docs / share / examples 等非代码目录整棵跳过
                if !is_non_code_dir(name) {
                    subdirs.push(path);
                }
            }
            _ => {}
        }
    }
    if has_header {
        header_dirs.push(dir.to_path_buf());
    }
    for sub in subdirs {
        collect_deployed_content(&sub, depth + 1, scanned, header_dirs, lib_files);
    }
}

/// 环境索引：枚举工具链缓存 root 下所有「已部署第三方库」子目录（含头或库文件）。
pub fn scan_deployed_lib_dirs(root: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let Ok(rd) = std::fs::read_dir(root) else {
        return out;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        // 工具链安装目录（MinGW 自带 include/lib）绝不算「已部署第三方库」
        if looks_like_toolchain(&p) {
            continue;
        }
        let mut header_dirs = Vec::new();
        let mut lib_files = Vec::new();
        let mut scanned = 0usize;
        collect_deployed_content(&p, 0, &mut scanned, &mut header_dirs, &mut lib_files);
        if !header_dirs.is_empty() || !lib_files.is_empty() {
            out.push(p);
        }
    }
    out
}

/// 从库文件名提取 `-l` 名：libwhisper.dll.a → whisper；libopencv_world4100.dll.a → opencv_world4100。
fn lib_link_name(file: &Path) -> Option<String> {
    let name = file.file_name()?.to_str()?;
    let stem = name
        .strip_suffix(".dll.a")
        .or_else(|| name.strip_suffix(".a"))?;
    let stem = stem.strip_prefix("lib").unwrap_or(stem);
    if stem.is_empty() {
        return None;
    }
    Some(stem.to_string())
}

/// 项目引用的已部署第三方库的 `-I` 目录列表（源码 `#include` 命中某已部署库内的头文件）。
pub fn deployed_include_dirs(root: &Path, sources: &[PathBuf]) -> Vec<PathBuf> {
    let libs = scan_deployed_lib_dirs(root);
    let mut out: Vec<PathBuf> = Vec::new();
    for src in sources {
        let Ok(code) = std::fs::read_to_string(src) else {
            continue;
        };
        for header in extract_included_headers(&code) {
            for lib in &libs {
                if let Some(hp) = locate_header(lib, &header) {
                    if let Some(inc) = hp.parent() {
                        if !out.iter().any(|x| x == inc) {
                            out.push(inc.to_path_buf());
                        }
                    }
                }
            }
        }
    }
    out
}

/// 项目引用的已部署第三方库的 `-L` 目录与 `-l` 名。
/// 只收「被源码引用」的库（其头文件目录出现在 [`deployed_include_dirs`] 结果中的库）。
pub fn deployed_link_args(root: &Path, sources: &[PathBuf]) -> Vec<(PathBuf, Vec<String>)> {
    let libs = scan_deployed_lib_dirs(root);
    let incs = deployed_include_dirs(root, sources);
    // 源码里真实出现的头文件名：`-l` 白名单依据。库名必须与某个 include 相关，
    // 才能进链接参数；躺在一个目录里但没人引用的 libbz2.a 永远变不成 -lbz2。
    let mut headers: Vec<String> = Vec::new();
    for src in sources {
        if let Ok(code) = std::fs::read_to_string(src) {
            headers.extend(extract_included_headers(&code));
        }
    }
    let mut out: Vec<(PathBuf, Vec<String>)> = Vec::new();
    for lib in libs {
        let mut header_dirs = Vec::new();
        let mut lib_files = Vec::new();
        let mut scanned = 0usize;
        collect_deployed_content(&lib, 0, &mut scanned, &mut header_dirs, &mut lib_files);
        // 该库是否被引用：任一 header_dirs 出现在命中 -I 列表
        let referenced = header_dirs.iter().any(|hd| incs.iter().any(|i| i == hd));
        if !referenced || lib_files.is_empty() {
            continue;
        }
        // -L 目录取库文件所在目录（通常只有一层，取第一个父目录即可）
        let mut dirs: Vec<PathBuf> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        for f in &lib_files {
            if let Some(parent) = f.parent() {
                if !dirs.iter().any(|d| d == parent) {
                    dirs.push(parent.to_path_buf());
                }
            }
            if let Some(n) = lib_link_name(f) {
                // 白名单校验：库名必须与源码 include 对得上（whisper.h → whisper）
                if link_name_matches_headers(&n, &headers) && !names.iter().any(|x| x == &n) {
                    names.push(n);
                }
            }
        }
        if names.is_empty() {
            continue;
        }
        names.sort();
        for d in dirs {
            out.push((d, names.clone()));
        }
    }
    out
}


// ---------- 4. 库文件目录定位 ----------

/// 在单个已部署库目录下定位「库文件目录」：复用 [`collect_deployed_content`] 收集全部库文件，
/// 返回聚集库文件最多的父目录；纯头文件库（无库文件）返回 None。
pub fn locate_lib_dir(root: &Path) -> Option<PathBuf> {
    let mut header_dirs = Vec::new();
    let mut lib_files = Vec::new();
    let mut scanned = 0usize;
    collect_deployed_content(root, 0, &mut scanned, &mut header_dirs, &mut lib_files);
    let _ = header_dirs; // 本函数只关心库文件
    if lib_files.is_empty() {
        return None;
    }
    // 统计每个父目录的库文件数，取最多者
    let mut best: Option<(usize, PathBuf)> = None;
    for f in &lib_files {
        if let Some(parent) = f.parent() {
            let count = lib_files
                .iter()
                .filter(|x| x.parent() == Some(parent))
                .count();
            if best.as_ref().map_or(true, |(c, _)| count > *c) {
                best = Some((count, parent.to_path_buf()));
            }
        }
    }
    best.map(|(_, dir)| dir)
}

// ---------- 5. AI 回复解析 ----------

/// AI 给出的依赖包建议。
#[derive(Debug)]
struct DepAdvice {
    name: String,
    url: String,
    kind: Option<String>,
}

/// 把缺失头文件的求助 Prompt 发给副大脑，并解析其返回的 JSON。
///
/// 单独拆出，方便将来替换为 mock 数据源做集成测试。
async fn ask_ai_for_dep(header: &str) -> Result<DepAdvice, AppError> {
    let prompt = format!(
        "我在用 Windows MinGW-w64 (g++) 编译 C++ 项目，缺少头文件 `{header}`\
         （g++ 报 fatal error: {header}: No such file or directory）。\n\
         请给出一个包含该头文件的「绿色压缩包」直接下载链接，要求：\n\
         1. 必须是 https 直链，域名优先 github.com / gitee.com / huggingface.co / hf-mirror.com / sourceforge.net；\n\
         2. 压缩包必须是 zip，解压后包含 {header}，能在 Windows MinGW 下直接使用（源码包或预编译包均可）；\n\
         3. 不要给安装器、网页下载页或需要登录的链接。\n\
         只输出一个 JSON 对象，不要解释，不要多余文字：\n\
         {{\"name\": \"whisper.cpp\", \"url\": \"https://.../whisper.cpp.zip\", \"kind\": \"zip\"}}"
    );
    let reply = crate::bootstrap::bootstrap_ask_ai(prompt).await?;
    parse_ai_advice(&reply)
}

/// 从 AI 的 Markdown 回复中提取第一个 JSON 对象并解析出 name / url / kind。
fn parse_ai_advice(reply: &str) -> Result<DepAdvice, AppError> {
    let json = extract_first_json(reply).ok_or_else(|| {
        AppError::new("DEP_AI_NO_JSON", "AI 没有返回可解析的 JSON 对象").with_detail(snippet(reply))
    })?;
    let value: serde_json::Value = serde_json::from_str(&json).map_err(|e| {
        AppError::new("DEP_AI_BAD_JSON", "AI 返回的 JSON 无法解析").with_detail(e.to_string())
    })?;
    let url = value
        .get("url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::new("DEP_AI_NO_URL", "AI 返回的 JSON 缺少 url 字段"))?
        .to_string();
    let name = value
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let kind = value
        .get("kind")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Ok(DepAdvice { name, url, kind })
}

/// 提取文本中第一个「平衡的」`{...}` JSON 对象（自动穿过 ```json 代码块等包裹）。
///
/// 扫描时跟踪字符串状态与转义，字符串里的花括号不参与配对。
pub fn extract_first_json(text: &str) -> Option<String> {
    let chars: Vec<char> = text.chars().collect();
    let start = chars.iter().position(|&c| c == '{')?;
    let mut depth: i32 = 0;
    let mut in_str = false;
    let mut escaped = false;
    for (i, &c) in chars.iter().enumerate().skip(start) {
        if in_str {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_str = false;
            }
            continue;
        }
        match c {
            '"' => in_str = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(chars[start..=i].iter().collect());
                }
            }
            _ => {}
        }
    }
    None
}

fn snippet(text: &str) -> String {
    text.chars().take(300).collect()
}

// ---------- 6. URL 校验 ----------

/// 校验下载直链：必须 https，且 host 命中白名单；否则 `DEP_URL_NOT_ALLOWED`。
fn validate_download_url(url: &str) -> Result<(), AppError> {
    let url = url.trim();
    if !url.to_ascii_lowercase().starts_with("https://") {
        return Err(AppError::new("DEP_URL_NOT_ALLOWED", "仅允许 https 下载链接")
            .with_detail(format!("收到：{url}")));
    }
    let host = host_of(url)
        .ok_or_else(|| AppError::new("DEP_URL_NOT_ALLOWED", "无法解析下载链接的域名"))?;
    if !host_allowed(&host) {
        return Err(AppError::new("DEP_URL_NOT_ALLOWED", "下载域名不在白名单内，已拒绝")
            .with_detail(format!("{host} 不在 github/gitee/huggingface 等受信域名中")));
    }
    Ok(())
}

/// 从 URL 提取小写 host（剥掉 userinfo、端口）。
fn host_of(url: &str) -> Option<String> {
    let (_, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    let host = authority.split(':').next()?;
    if host.is_empty() {
        None
    } else {
        Some(host.to_ascii_lowercase())
    }
}

/// host 是否命中白名单：完全相同，或以 `.<白名单域名>` 结尾（必须落在点边界上）。
fn host_allowed(host: &str) -> bool {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    ALLOWED_HOSTS.iter().any(|allowed| {
        h == *allowed
            || h.strip_suffix(*allowed)
                .map_or(false, |prefix| prefix.ends_with('.'))
    })
}

/// 包格式校验：只接受 zip；tar.gz / tgz / 7z 等明确报 `DEP_UNSUPPORTED_PACKAGE`。
fn ensure_zip_package(kind: Option<&str>, url: &str) -> Result<(), AppError> {
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    let kind = kind
        .map(|k| k.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let unsupported = matches!(
        kind.as_str(),
        "tar.gz" | "tgz" | "7z" | "tar" | "rar" | "xz"
    ) || path.ends_with(".tar.gz")
        || path.ends_with(".tgz")
        || path.ends_with(".7z")
        || path.ends_with(".rar")
        || path.ends_with(".tar");
    if unsupported {
        return Err(AppError::new(
            "DEP_UNSUPPORTED_PACKAGE",
            "目前只支持 zip 压缩包，tar.gz / tgz / 7z 等格式暂不支持",
        )
        .with_detail(format!("kind={kind}, url={url}")));
    }
    if kind != "zip" && !path.ends_with(".zip") {
        return Err(AppError::new(
            "DEP_UNSUPPORTED_PACKAGE",
            "目前只支持 zip 直链（url 以 .zip 结尾，或 kind 标注为 zip）",
        )
        .with_detail(format!("kind={kind}, url={url}")));
    }
    Ok(())
}

// ---------- 7. 下载 ----------

/// 下载进度回调：`(已下载字节, 总字节)`。`None` = 静默下载（主脑自愈），不通知 UI。
/// `Send + Sync`：闭包可能捕获 AppHandle，跨 await 传递。
pub type DownloadProgress = Box<dyn Fn(u64, u64) + Send + Sync>;

/// 流式下载到本地临时文件。
///
/// - 总超时 10 分钟（reqwest client timeout）；
/// - Content-Length > 200 MiB 直接拒绝；
/// - 边下边统计字节，超过 200 MiB 立即中止（防 Content-Length 谎报）。
/// - `progress`：下载进度回调（已下载字节, 总字节），按 ~1% 粒度节流调用；
///   `None` = 静默下载（主脑自愈路径），不发射任何 UI 事件。
async fn download_zip(
    url: &str,
    dest: &Path,
    progress: Option<&DownloadProgress>,
) -> Result<(), AppError> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .map_err(|e| {
            AppError::new("DEP_DOWNLOAD_FAILED", "创建下载客户端失败").with_detail(e.to_string())
        })?;
    let resp = client.get(url).send().await.map_err(|e| {
        AppError::new("DEP_DOWNLOAD_FAILED", "下载依赖包失败，请检查网络").with_detail(e.to_string())
    })?;
    if !resp.status().is_success() {
        return Err(AppError::new("DEP_DOWNLOAD_FAILED", "下载依赖包失败")
            .with_detail(format!("HTTP {}", resp.status())));
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_DOWNLOAD_BYTES {
            return Err(too_large(len));
        }
    }

    let total = resp.content_length().unwrap_or(0);
    let mut file = std::fs::File::create(dest)
        .map_err(|e| AppError::internal().with_detail(format!("创建临时文件失败：{e}")))?;
    let mut stream = resp.bytes_stream();
    let mut done: u64 = 0;
    // 进度节流：1% 粒度（100 事件封顶），避免大文件（数百 MB）刷爆 IPC
    let mut last_pct: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| {
            AppError::new("DEP_DOWNLOAD_FAILED", "下载中断").with_detail(e.to_string())
        })?;
        done += chunk.len() as u64;
        if done > MAX_DOWNLOAD_BYTES {
            // Windows 下必须先关句柄才能删除
            drop(file);
            let _ = std::fs::remove_file(dest);
            return Err(too_large(done));
        }
        file.write_all(&chunk)
            .map_err(|e| AppError::internal().with_detail(format!("写入临时文件失败：{e}")))?;
        // 🎯 实时进度：把「正在下载依赖 (xx%)」emit 到前端，消除环境自愈黑盒（体验黑洞#2）
        if let Some(p) = progress {
            if total > 0 {
                let pct = (done * 100 / total).min(100);
                if pct != last_pct {
                    last_pct = pct;
                    p(done, total);
                }
            }
        }
    }
    file.flush()
        .map_err(|e| AppError::internal().with_detail(format!("写入临时文件失败：{e}")))?;
    Ok(())
}

fn too_large(bytes: u64) -> AppError {
    AppError::new(
        "DEP_TOO_LARGE",
        format!(
            "依赖包超过 200 MiB（{} MiB），已拒绝下载",
            bytes / 1048576
        ),
    )
}

// ---------- 8. 解压（zip v2 API + Zip Slip 防护） ----------

/// 把 zip 解压到 `target`。
///
/// zip 2.x API：`ZipArchive::new` → `archive.by_index(i)` → `ZipFile`。
/// 安全：条目路径先过 [`safe_entry_path`]，含 `..`、绝对路径、盘符的条目直接跳过；
/// 同时限制条目总数与解压后总字节数，防炸弹包。
fn extract_zip(zip_path: &Path, target: &Path) -> Result<(), AppError> {
    let file = std::fs::File::open(zip_path).map_err(|e| {
        AppError::new("DEP_EXTRACT_FAILED", "无法打开下载的压缩包").with_detail(e.to_string())
    })?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| {
        AppError::new("DEP_EXTRACT_FAILED", "下载内容不是有效的 zip 文件").with_detail(e.to_string())
    })?;
    if archive.len() > MAX_SCAN_ENTRIES {
        return Err(AppError::new(
            "DEP_UNSUPPORTED_PACKAGE",
            format!("压缩包条目过多（{}），已拒绝解压", archive.len()),
        ));
    }
    std::fs::create_dir_all(target)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| {
            AppError::new("DEP_EXTRACT_FAILED", "读取压缩包条目失败").with_detail(e.to_string())
        })?;
        // Zip Slip：非法路径条目直接跳过，绝不落盘
        let Some(rel) = safe_entry_path(entry.name()) else {
            continue;
        };
        let out = target.join(&rel);
        if entry.is_dir() {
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
        std::io::copy(&mut entry, &mut w).map_err(|e| {
            AppError::new("DEP_EXTRACT_FAILED", "解压写入失败").with_detail(e.to_string())
        })?;
        total += std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
        if total > MAX_EXTRACT_BYTES {
            return Err(AppError::new(
                "DEP_EXTRACT_FAILED",
                "压缩包解压后体积异常，已中止（疑似压缩炸弹）",
            ));
        }
    }
    Ok(())
}

/// 把 zip 条目名转成安全的相对路径；不安全（`..` / 绝对路径 / 盘符）返回 None。
fn safe_entry_path(raw: &str) -> Option<PathBuf> {
    let normalized = raw.replace('\\', "/");
    if normalized.is_empty() || normalized.starts_with('/') {
        return None;
    }
    // Windows 盘符（C:foo）与 UNC（//server）一律拒绝
    if normalized.as_bytes().get(1) == Some(&b':') {
        return None;
    }
    let mut out = PathBuf::new();
    for comp in Path::new(&normalized).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

// ---------- 9. 主流程 ----------

/// 依赖自寻址主流程：缓存 → 问 AI → 校验 URL → 下载 → 解压 → 定位头文件。
///
/// 成功后返回头文件所在目录（调用方拼 `-I`），并删除临时 zip。
/// 本函数不做任何 UI/事件通知，日志由调用方负责。
/// `progress`：下载进度回调（授权路径传 Some，主脑静默自愈传 None）。
pub async fn resolve_dep(
    header: &str,
    progress: Option<&DownloadProgress>,
) -> Result<FetchedDep, AppError> {
    let file = header_file_name(header);
    if file.is_empty() {
        return Err(AppError::new("DEP_HEADER_INVALID", "缺失头文件名称为空"));
    }
    let root = toolchains_root();

    // 1. 缓存命中：历史上已为同名头文件解压过依赖目录
    if let Some(hit) = find_cached_in(&root, file) {
        return Ok(hit);
    }

    // 2. 问 AI 要直链
    let advice = ask_ai_for_dep(file).await?;

    // 3. URL 白名单 + 包格式校验（http 明文、未知域名、非 zip 一律拒绝）
    validate_download_url(&advice.url)?;
    ensure_zip_package(advice.kind.as_deref(), &advice.url)?;

    let stem = header_stem(file).unwrap_or_else(|| "dep".to_string());
    let downloads = root.join("downloads");
    std::fs::create_dir_all(&downloads)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let tmp_zip = downloads.join(format!("{stem}.zip"));
    let target = root.join(&stem);

    // 4~5. 下载 + 解压；任一步失败都清理临时文件与半成品目录
    let outcome = async {
        download_zip(&advice.url, &tmp_zip, progress).await?;
        if target.exists() {
            std::fs::remove_dir_all(&target)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        std::fs::create_dir_all(&target)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        extract_zip(&tmp_zip, &target)?;
        Ok::<(), AppError>(())
    }
    .await;
    if let Err(e) = outcome {
        let _ = std::fs::remove_file(&tmp_zip);
        let _ = std::fs::remove_dir_all(&target);
        return Err(e);
    }

    // 6. 定位头文件
    let Some(header_path) = locate_header(&target, file) else {
        let _ = std::fs::remove_file(&tmp_zip);
        let _ = std::fs::remove_dir_all(&target);
        let label = if advice.name.trim().is_empty() {
            "AI 指定的依赖包"
        } else {
            advice.name.trim()
        };
        return Err(AppError::new(
            "DEP_HEADER_NOT_FOUND",
            format!("已下载 {label}，但包内未找到头文件 {file}"),
        )
        .with_detail(format!("解压目录：{}", target.display())));
    };
    let include_dir = header_path.parent().unwrap_or(&target).to_path_buf();

    // 7. 成功后删除临时 zip（解压结果保留供缓存复用）
    let _ = std::fs::remove_file(&tmp_zip);
    Ok(FetchedDep {
        include_dir,
        header_path,
    })
}

// ---------- 10. 授权安装（一键授权后执行） ----------

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 授权后的完整下载流程：`resolve_dep` 下载/解压/定位，成功后写环境索引。
///
/// 由命令层 `install_missing_env` 在用户点击「授权下载并部署」后调用；
/// `lib_name` 是前端给的库名（用于索引），
/// 允许与头文件去扩展名不一致（如 libName=`whisper.cpp` 而 header=`whisper.h`）。
pub async fn resolve_dep_authorized(
    header: &str,
    lib_name: &str,
    progress: Option<&DownloadProgress>,
) -> Result<FetchedDep, AppError> {
    let dep = resolve_dep(header, progress).await?;
    let stem = header_stem(header).unwrap_or_else(|| "dep".to_string());
    let target = toolchains_root().join(&stem);
    let lib_dir = locate_lib_dir(&target);
    let lib = if lib_name.trim().is_empty() {
        stem.clone()
    } else {
        lib_name.trim().to_string()
    };
    let entry = EnvIndex {
        lib,
        header: header_file_name(header).to_string(),
        include: dep.include_dir.clone(),
        lib_dir,
        installed_at: now_ms(),
    };
    upsert_env_index(entry)?;
    Ok(dep)
}

// ---------- ccache 自举（ccache 能力阶段 1：平台绿色包，不进安装包）----------
//
// ccache 是「编译缓存」绿色工具（单文件 exe，约 1.5MB），平台按需下载到
// `%APPDATA%/WebToExeLhm/toolchains/ccache/`，与 whisper.cpp 等第三方绿色包同目录同机制，
// 不污染用户系统、不进安装包体积、可随时删。
//
// 设计口径（共识见 docs/并行任务握手-20261120.md）：
// - **默认关**：只有用户显式开启 ccache 偏好后，构建才调 `ensure_ccache`；
// - **首次自检**：下载/部署后，由 cpp17 构建侧对同一 TU 连编两次判定 HIT/MISS，
//   不命中则本轮降级直连 g++ 并写日志（不阻断构建）；
// - **版本锁死**：固定 ccache 版本，避免上游 breaking 击穿构建。

/// ccache 固定版本（锁死，防上游 breaking change）。
pub const CCACHE_VERSION: &str = "4.12.1";

/// ccache Windows x86_64 官方发行包（GitHub 官方 release，1.5MB 级；版本锁死 `CCACHE_VERSION`）。
fn ccache_zip_url() -> String {
    format!(
        "https://github.com/ccache/ccache/releases/download/v{v}/ccache-{v}-windows-x86_64.zip",
        v = CCACHE_VERSION
    )
}

/// ccache.exe 在发行 zip 里的相对路径（解压后直接是 ccache.exe，无子目录）。
const CCACHE_EXE_IN_ZIP: &str = "ccache.exe";

/// ccache 部署目录：`%APPDATA%/WebToExeLhm/toolchains/ccache/`。
pub fn ccache_dir() -> PathBuf {
    toolchains_root().join("ccache")
}

/// 已部署的 ccache.exe 路径（不存在返回 None）。
pub fn ccache_exe() -> Option<PathBuf> {
    let p = ccache_dir().join("ccache.exe");
    p.is_file().then_some(p)
}

/// 探测 ccache 是否已部署且可执行（`ccache --version` 成功）。
/// 纯检测，不下载；给构建侧「默认关」判断用。
pub fn ccache_available() -> Option<PathBuf> {
    let exe = ccache_exe()?;
    let out = std::process::Command::new(&exe).arg("--version").output();
    match out {
        Ok(o) if o.status.success() => Some(exe),
        _ => None,
    }
}

/// 自举 ccache：已部署直接返回；未部署则下载官方 zip + 解压定位 ccache.exe。
///
/// - 幂等：已存在可执行的 ccache.exe 不重复下载；
/// - 下载/解压失败不 panic，返回 Err 由调用方决定降级（默认关 → 直连 g++）；
/// - `CCACHE_DIR` 与 ccache.exe 同目录（`toolchains/ccache/.cache`），平台自管，不进项目目录。
pub async fn ensure_ccache(progress: Option<&DownloadProgress>) -> Result<PathBuf, AppError> {
    if let Some(exe) = ccache_available() {
        return Ok(exe);
    }
    let dir = ccache_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|e| AppError::internal().with_detail(format!("创建 ccache 目录失败：{e}")))?;

    // 校验已存在但不可执行的旧 exe：删掉重下（防半截部署）
    let existing = dir.join("ccache.exe");
    if existing.exists() {
        let _ = std::fs::remove_file(&existing);
    }

    let zip_path = dir.join("ccache.zip");
    if zip_path.exists() {
        let _ = std::fs::remove_file(&zip_path);
    }
    download_zip(&ccache_zip_url(), &zip_path, progress).await?;
    extract_zip(&zip_path, &dir)
        .map_err(|e| AppError::new("CCACHE_DEPLOY_FAILED", "ccache 解压失败").with_detail(e.to_string()))?;
    let _ = std::fs::remove_file(&zip_path);

    let exe = dir.join(CCACHE_EXE_IN_ZIP);
    if !exe.is_file() {
        return Err(AppError::new(
            "CCACHE_DEPLOY_FAILED",
            "ccache 部署后未找到 ccache.exe（发行包结构可能变更）",
        ));
    }
    // 部署后再自检一次（--version 通才算成功）
    ccache_available().ok_or_else(|| {
        AppError::new("CCACHE_DEPLOY_FAILED", "ccache 部署后仍不可执行")
    })
}

/// ccache 自管缓存目录：与 ccache.exe 同目录下的 `.cache`。
/// 构建侧把 `CCACHE_DIR` 设成它，缓存不写进项目、随 `prune` 机制可清。
pub fn ccache_cache_dir() -> PathBuf {
    ccache_dir().join(".cache")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tmp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "webtoexe-depfetch-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 现场造一个 zip（用于解压 / 定位 / Zip Slip 测试）
    fn make_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let f = std::fs::File::create(path).unwrap();
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, body) in entries {
            w.start_file(*name, opts).unwrap();
            w.write_all(*body).unwrap();
        }
        w.finish().unwrap();
    }

    /// H2 持久化缓存不变量：CCACHE_DIR 真源必须是 ccache.exe 同目录下的 `.cache`
    /// 子目录（跨构建/重启保留、不进项目目录）。主编译轮 / 重试轮 / 自检轮三处
    /// 都把 `CCACHE_DIR` 指向它，缓存才真正持久复用；此测试锁定该路径契约。
    #[test]
    fn ccache_cache_dir_is_persistent_dotcache_under_toolchains() {
        let cache = ccache_cache_dir();
        let exe_dir = ccache_dir();
        // 是 ccache.exe 同目录的子目录
        assert_eq!(
            cache.parent(),
            Some(exe_dir.as_path()),
            "cache_dir 应是 ccache_dir 的直接子目录，实际 {cache:?}"
        );
        // 目录名固定为 .cache
        assert_eq!(
            cache.file_name().and_then(|n| n.to_str()),
            Some(".cache"),
            "cache_dir 目录名应为 .cache，实际 {cache:?}"
        );
        // 绝不等于 ccache.exe 目录本身（否则缓存与 exe 混放）
        assert_ne!(cache, exe_dir);
    }

    #[test]
    fn parses_three_missing_header_formats_with_dedup_and_limit() {
        let stderr = concat!(
            "main.cpp:3:10: fatal error: whisper.h: No such file or directory\n",
            "src/a.cpp:1:10: fatal error: some/path/ggml.h: No such file or directory\n",
            "x.cpp:2:10: fatal error: \"portaudio.h\": No such file\n",
            "y.cpp:3:10: fatal error: whisper.h: No such file or directory\n",
            "plain text without any error\n",
        );
        assert_eq!(
            parse_missing_headers(stderr),
            vec!["whisper.h", "ggml.h", "portaudio.h"]
        );

        // 上限 4 个
        let mut many = String::new();
        for i in 0..10 {
            many.push_str(&format!(
                "a.cpp:1:1: fatal error: h{i}.h: No such file or directory\n"
            ));
        }
        assert_eq!(parse_missing_headers(&many).len(), MAX_MISSING_HEADERS);
        assert!(parse_missing_headers("no errors here").is_empty());
    }

    #[test]
    fn extracts_first_balanced_json() {
        // 裸 JSON
        assert_eq!(
            extract_first_json(r#"{"name":"a","url":"https://e/x.zip"}"#).as_deref(),
            Some(r#"{"name":"a","url":"https://e/x.zip"}"#)
        );
        // ```json 代码块包裹
        let fenced = "好的，如下：\n```json\n{\"name\":\"a\",\"url\":\"https://e/x.zip\"}\n```\n以上";
        assert_eq!(
            extract_first_json(fenced).as_deref(),
            Some("{\"name\":\"a\",\"url\":\"https://e/x.zip\"}")
        );
        // 文本混排 + 字符串里的花括号不参与配对
        assert_eq!(
            extract_first_json(r#"前缀 {"a":"}","b":{"c":1}} 后缀"#).as_deref(),
            Some(r#"{"a":"}","b":{"c":1}}"#)
        );
        assert!(extract_first_json("没有 JSON").is_none());
        assert!(extract_first_json(r#"{"a":1"#).is_none());
    }

    #[test]
    fn parses_ai_advice_from_fenced_json() {
        let reply = "建议使用 whisper.cpp：\n```json\n{\"name\":\"whisper.cpp\",\"url\":\"https://github.com/x/y.zip\",\"kind\":\"zip\"}\n```";
        let advice = parse_ai_advice(reply).unwrap();
        assert_eq!(advice.name, "whisper.cpp");
        assert_eq!(advice.url, "https://github.com/x/y.zip");
        assert_eq!(advice.kind.as_deref(), Some("zip"));
        // 缺 url 必须报错
        assert_eq!(
            parse_ai_advice(r#"{"name":"x"}"#).unwrap_err().code,
            "DEP_AI_NO_URL"
        );
    }

    #[test]
    fn url_whitelist_exact_and_subdomain_rules() {
        // 精确 host
        assert!(validate_download_url(
            "https://github.com/ggml-org/whisper.cpp/archive/refs/heads/master.zip"
        )
        .is_ok());
        // 白名单中的子域名（精确项）
        assert!(validate_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset/x.zip"
        )
        .is_ok());
        assert!(validate_download_url("https://huggingface.co/x/y.zip").is_ok());
        // 后缀匹配必须落在点边界：cdn.gitee.com 通过，evilgithub.com 不通过
        assert!(validate_download_url("https://cdn.gitee.com/x.zip").is_ok());
        assert!(validate_download_url("https://evilgithub.com/x.zip").is_err());
        assert!(validate_download_url("https://github.com.evil.com/x.zip").is_err());
        // 大小写不敏感
        assert!(validate_download_url("HTTPS://GITHUB.COM/x.zip").is_ok());
        // http 明文拒绝
        assert_eq!(
            validate_download_url("http://github.com/x.zip").unwrap_err().code,
            "DEP_URL_NOT_ALLOWED"
        );
        // 非白名单域名拒绝
        assert_eq!(
            validate_download_url("https://example.com/x.zip")
                .unwrap_err()
                .code,
            "DEP_URL_NOT_ALLOWED"
        );
    }

    #[test]
    fn only_zip_package_is_accepted() {
        assert!(ensure_zip_package(Some("zip"), "https://github.com/x/y").is_ok());
        assert!(ensure_zip_package(None, "https://github.com/x/y.zip?raw=1").is_ok());
        for url in [
            "https://github.com/x/y.tar.gz",
            "https://github.com/x/y.tgz",
            "https://github.com/x/y.7z",
        ] {
            assert_eq!(
                ensure_zip_package(None, url).unwrap_err().code,
                "DEP_UNSUPPORTED_PACKAGE"
            );
        }
        assert_eq!(
            ensure_zip_package(Some("tar.gz"), "https://github.com/x/y")
                .unwrap_err()
                .code,
            "DEP_UNSUPPORTED_PACKAGE"
        );
    }

    #[test]
    fn zip_extract_and_locate_header() {
        let root = tmp_dir("zip");
        let zip_path = root.join("whisper.zip");
        make_zip(
            &zip_path,
            &[
                ("whisper-1.0/include/whisper.h", b"// header"),
                ("whisper-1.0/src/main.cpp", b"int main(){return 0;}"),
            ],
        );

        let target = root.join("whisper");
        extract_zip(&zip_path, &target).unwrap();
        let found = locate_header(&target, "whisper.h").expect("应能定位头文件");
        assert!(found.ends_with("whisper-1.0/include/whisper.h"));

        // 同目录结构下缓存探测应直接命中（不触网、不走 AI）
        let dep = find_cached_in(&root, "whisper.h").expect("缓存应命中");
        assert_eq!(dep.include_dir, target.join("whisper-1.0").join("include"));
        assert_eq!(dep.header_path, found);

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn zip_slip_and_absolute_entries_are_skipped() {
        let dir = tmp_dir("slip");
        let zip_path = dir.join("evil.zip");
        // 恶意条目：跳出解压根
        make_zip(
            &zip_path,
            &[
                ("../../evil.h", b"evil"),
                ("safe/good.h", b"ok"),
            ],
        );
        let target = dir.join("out");
        extract_zip(&zip_path, &target).unwrap();

        assert!(!dir.join("evil.h").exists(), "Zip Slip 条目不得跳出解压根");
        assert!(!target.join("evil.h").exists());
        assert!(target.join("safe").join("good.h").exists());

        // 路径过滤函数本身
        assert!(safe_entry_path("../../evil.h").is_none());
        assert!(safe_entry_path("/etc/passwd").is_none());
        assert!(safe_entry_path("C:\\evil.h").is_none());
        assert!(safe_entry_path("..\\..\\evil.h").is_none());
        assert_eq!(
            safe_entry_path("a/./b.h"),
            Some(PathBuf::from("a").join("b.h"))
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cache_hit_path_does_not_need_network() {
        let root = tmp_dir("cache");
        let include = root.join("whisper").join("include");
        std::fs::create_dir_all(&include).unwrap();
        std::fs::write(include.join("whisper.h"), b"// cached").unwrap();

        let dep = find_cached_in(&root, "whisper.h").expect("应命中缓存");
        assert_eq!(dep.include_dir, include);
        assert_eq!(dep.header_path, include.join("whisper.h"));

        assert!(find_cached_in(&root, "absent.h").is_none());
        std::fs::remove_dir_all(&root).ok();
    }

    // ---------- 环境索引：已部署第三方库主动 -I / -L / -l ----------

    #[test]
    fn extract_included_headers_parses_angle_and_quote_and_dedups() {
        let code = "#include <whisper.h>\n#include \"opencv2/core.hpp\"\n#include <Whisper.h>\n#include <iostream>\n";
        let hs = super::extract_included_headers(code);
        assert!(hs.iter().any(|h| h.eq_ignore_ascii_case("whisper.h")), "命中 whisper.h，got {:?}", hs);
        assert!(hs.iter().any(|h| h == "core.hpp"), "命中 core.hpp（剥路径），got {:?}", hs);
        // 大小写不敏感去重：<whisper.h> 与 <Whisper.h> 只算一个
        let whisper_count = hs.iter().filter(|h| h.eq_ignore_ascii_case("whisper.h")).count();
        assert_eq!(whisper_count, 1, "whisper.h 去重，got {:?}", hs);
        assert!(!hs.iter().any(|h| h == "iostream"), "标准库也解析但不应作为已部署库匹配");
    }

    #[test]
    fn deployed_include_dirs_returns_only_referenced_lib() {
        let root = tmp_dir("envidx");
        // 部署两个库：whisper（有头文件）、unused（有头文件但源码不引用）
        let wh_inc = root.join("whisper").join("include");
        std::fs::create_dir_all(&wh_inc).unwrap();
        std::fs::write(wh_inc.join("whisper.h"), b"// wh").unwrap();
        let unused_inc = root.join("unused").join("include");
        std::fs::create_dir_all(&unused_inc).unwrap();
        std::fs::write(unused_inc.join("unused.h"), b"// un").unwrap();

        // 源码引用 whisper.h
        let src = tmp_dir("srcdir");
        std::fs::create_dir_all(&src).unwrap();
        let main = src.join("main.cpp");
        std::fs::write(&main, "#include <whisper.h>\nint main(){return 0;}\n").unwrap();
        let sources = vec![main.clone()];

        let incs = super::deployed_include_dirs(&root, &sources);
        assert!(incs.iter().any(|i| i == &wh_inc), "命中 whisper 的 include，got {:?}", incs);
        assert!(!incs.iter().any(|i| i == &unused_inc), "未引用库不注入，got {:?}", incs);

        // 无引用 → 空
        let empty_src = src.join("empty.cpp");
        std::fs::write(&empty_src, "int main(){return 0;}\n").unwrap();
        assert!(super::deployed_include_dirs(&root, &[empty_src]).is_empty(), "无 include 不命中");
        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_dir_all(&src).ok();
    }

    #[test]
    fn deployed_link_args_extracts_lib_dir_and_name() {
        let root = tmp_dir("linkidx");
        // whisper 库：include + lib（含 .dll.a）
        let inc = root.join("whisper").join("include");
        let lib = root.join("whisper").join("lib");
        std::fs::create_dir_all(&inc).unwrap();
        std::fs::create_dir_all(&lib).unwrap();
        std::fs::write(inc.join("whisper.h"), b"// wh").unwrap();
        std::fs::write(lib.join("libwhisper.dll.a"), b"// lib").unwrap();

        let src = tmp_dir("srcdir2");
        std::fs::create_dir_all(&src).unwrap();
        let main = src.join("main.cpp");
        std::fs::write(&main, "#include <whisper.h>\nint main(){return 0;}\n").unwrap();

        let links = super::deployed_link_args(&root, &[main.clone()]);
        assert!(!links.is_empty(), "应返回 whisper 的 -L/-l，got {:?}", links);
        let (dir, names) = &links[0];
        assert_eq!(dir, &lib, "-L 应为 lib 目录，got {:?}", dir);
        assert!(names.iter().any(|n| n == "whisper"), "-l 名应为 whisper，got {:?}", names);

        // 未引用 → 空
        let empty = src.join("e.cpp");
        std::fs::write(&empty, "int main(){return 0;}\n").unwrap();
        assert!(super::deployed_link_args(&root, &[empty]).is_empty(), "未引用不返回 -L");
        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_dir_all(&src).ok();
    }

    /// 回归：`licenses/mingw-w64/direct-x-COPYING.lib` 与 `COPYING.a` 绝不能变成链接参数。
    #[test]
    fn deployed_link_args_ignores_licenses_and_msvc_lib() {
        let root = tmp_dir("licenses");
        let inc = root.join("sdk").join("include");
        let lib = root.join("sdk").join("lib");
        let lic = root.join("sdk").join("licenses").join("mingw-w64");
        std::fs::create_dir_all(&inc).unwrap();
        std::fs::create_dir_all(&lib).unwrap();
        std::fs::create_dir_all(&lic).unwrap();
        std::fs::write(inc.join("sdk.h"), b"// sdk").unwrap();
        std::fs::write(lib.join("libsdk.a"), b"// lib").unwrap();
        std::fs::write(lib.join("COPYING.a"), b"// fake lib").unwrap();
        std::fs::write(lib.join("libsdk.lib"), b"// msvc").unwrap();
        std::fs::write(lic.join("direct-x-COPYING.lib"), b"// license text").unwrap();

        let src = tmp_dir("srcdir-lic");
        let main = src.join("main.cpp");
        std::fs::write(&main, "#include <sdk.h>\nint main(){return 0;}\n").unwrap();

        let links = super::deployed_link_args(&root, &[main]);
        let names: Vec<String> = links.iter().flat_map(|(_, n)| n.clone()).collect();
        assert!(names.iter().any(|n| n == "sdk"), "应保留真的库，got {:?}", names);
        assert!(
            !names.iter().any(|n| n.contains("COPYING") || n.contains("direct-x")),
            "许可证文件绝不能被当作库，got {:?}",
            names
        );

        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_dir_all(&src).ok();
    }

    /// 回归：工具链安装目录（含 bin/g++.exe）不能被当成「已部署第三方库」扫描，
    /// 否则 Hello World 也会因为 <bits/stdc++.h> 命中而带上 -lbz2。
    /// 这里按真实 MinGW 布局复刻：opt/lib/libbz2.dll.a + licenses/mingw-w64/direct-x-COPYING.lib。
    #[test]
    fn scan_deployed_lib_dirs_skips_toolchain_install() {
        let root = tmp_dir("toolchain-skip");
        let tc = root.join("mingw64-13.2.0");
        std::fs::create_dir_all(tc.join("bin")).unwrap();
        std::fs::create_dir_all(tc.join("include").join("bits")).unwrap();
        std::fs::create_dir_all(tc.join("lib")).unwrap();
        std::fs::create_dir_all(tc.join("opt").join("lib")).unwrap();
        std::fs::create_dir_all(tc.join("licenses").join("mingw-w64")).unwrap();
        std::fs::write(tc.join("bin").join("g++.exe"), b"x").unwrap();
        std::fs::write(tc.join("include").join("bits").join("stdc++.h"), b"x").unwrap();
        std::fs::write(tc.join("lib").join("libbz2.a"), b"x").unwrap();
        std::fs::write(tc.join("opt").join("lib").join("libbz2.dll.a"), b"x").unwrap();
        std::fs::write(
            tc.join("licenses").join("mingw-w64").join("direct-x-COPYING.lib"),
            b"x",
        )
        .unwrap();

        // Android SDK / NDK 布局同样不该被当成第三方库
        let sdk = root.join("android");
        std::fs::create_dir_all(sdk.join("lib")).unwrap();
        std::fs::write(sdk.join("source.properties"), b"x").unwrap();
        std::fs::write(sdk.join("lib").join("libbz2.a"), b"x").unwrap();

        assert!(
            super::scan_deployed_lib_dirs(&root).is_empty(),
            "工具链安装目录 / SDK 目录必须被排除"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    /// 回归：env-index.json 里落进 licenses / 已删除目录的脏条目，启动时必须被剔除。
    #[test]
    fn sanitize_env_index_drops_licenses_and_missing_paths() {
        let alive = tmp_dir("env-idx-alive");
        let inc = alive.join("include");
        let lib = alive.join("lib");
        std::fs::create_dir_all(&inc).unwrap();
        std::fs::create_dir_all(&lib).unwrap();
        let bad_lic = alive.join("licenses").join("mingw-w64");
        std::fs::create_dir_all(&bad_lic).unwrap();

        let keep = super::EnvIndex {
            lib: "whisper.cpp".into(),
            header: "whisper.h".into(),
            include: inc.clone(),
            lib_dir: Some(lib.clone()),
            installed_at: 1,
        };
        let mut dirty_lic = keep.clone();
        dirty_lic.lib = "direct-x-COPYING".into();
        dirty_lic.include = bad_lic.clone();
        dirty_lic.lib_dir = Some(bad_lic.clone());
        let mut dirty_missing = keep.clone();
        dirty_missing.lib = "gone".into();
        dirty_missing.include = alive.join("not-exist");
        dirty_missing.lib_dir = None;

        let kept = super::sanitize_env_index_list(vec![keep, dirty_lic, dirty_missing]);
        assert_eq!(kept.len(), 1, "只应保留合法条目，got {:?}", kept);
        assert_eq!(kept[0].lib, "whisper.cpp");

        std::fs::remove_dir_all(&alive).ok();
    }

    /// 本机实测（默认忽略）：用真实的 `%APPDATA%/WebToExeLhm/toolchains` 跑一遍扫描，
    /// 断言工具链/SDK 目录不会给 Hello World 产出任何 -I / -L / -l。
    #[test]
    #[ignore = "requires-toolchain: 需要本机真实 toolchains 目录"]
    fn real_toolchains_root_yields_no_args() {
        let root = super::toolchains_root();
        if !root.is_dir() {
            return;
        }
        let src = tmp_dir("real-scan");
        let main = src.join("main.cpp");
        std::fs::write(&main, "#include <iostream>\nint main(){return 0;}\n").unwrap();
        let incs = super::deployed_include_dirs(&root, &[main.clone()]);
        let links = super::deployed_link_args(&root, &[main]);
        println!("real includes = {:?}", incs);
        println!("real links = {:?}", links);
        assert!(incs.is_empty(), "真实工具链目录不应产生 -I: {:?}", incs);
        assert!(links.is_empty(), "真实工具链目录不应产生 -L/-l: {:?}", links);
        std::fs::remove_dir_all(&src).ok();
    }

    // ---------- 任务 2：库文件定位 + 环境索引 + 两阶段授权 ----------
    #[test]
    fn locate_lib_dir_finds_lib_folder_and_none_for_header_only() {
        let root = tmp_dir("libdir");
        // 库目录：含 .a 与 .dll.a
        let lib = root.join("whisper").join("lib");
        std::fs::create_dir_all(&lib).unwrap();
        std::fs::write(lib.join("libwhisper.a"), b"x").unwrap();
        std::fs::write(lib.join("libwhisper.dll.a"), b"x").unwrap();
        // include 目录：无库文件
        let inc = root.join("whisper").join("include");
        std::fs::create_dir_all(&inc).unwrap();
        std::fs::write(inc.join("whisper.h"), b"x").unwrap();

        let found = super::locate_lib_dir(&root).expect("应找到库目录");
        assert_eq!(found, lib, "应返回 lib 目录，got {:?}", found);

        // 纯头文件库 → None
        let hdr_only = tmp_dir("hdr-only");
        let hinc = hdr_only.join("sdk").join("include");
        std::fs::create_dir_all(&hinc).unwrap();
        std::fs::write(hinc.join("api.h"), b"x").unwrap();
        assert!(super::locate_lib_dir(&hdr_only).is_none(), "纯头文件库无 lib 目录");

        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_dir_all(&hdr_only).ok();
    }

    #[test]
    fn env_index_round_trip_and_corrupt_is_tolerant() {
        let dir = tmp_dir("envidx2");
        let path = dir.join("env-index.json");
        let e1 = EnvIndex {
            lib: "whisper".into(),
            header: "whisper.h".into(),
            include: PathBuf::from("C:/toolchains/whisper/include"),
            lib_dir: Some(PathBuf::from("C:/toolchains/whisper/lib")),
            installed_at: 1,
        };
        super::save_env_index_to(&path, std::slice::from_ref(&e1)).unwrap();
        let loaded = super::load_env_index_from(&path);
        assert_eq!(loaded.len(), 1, "应读回 1 条");
        assert_eq!(loaded[0].lib, "whisper");
        assert_eq!(loaded[0].header, "whisper.h");
        assert_eq!(loaded[0].include, PathBuf::from("C:/toolchains/whisper/include"));
        assert_eq!(
            loaded[0].lib_dir,
            Some(PathBuf::from("C:/toolchains/whisper/lib"))
        );

        // 损坏 JSON → 空列表，绝不 panic
        std::fs::write(&path, "{not json").unwrap();
        assert!(super::load_env_index_from(&path).is_empty());
        // 文件缺失 → 空列表
        assert!(super::load_env_index_from(&dir.join("nope.json")).is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }
}
