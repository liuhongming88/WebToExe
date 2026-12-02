// 模块二 · 外科手术补丁（SEARCH/REPLACE）Rust 实现
//
// 前端不再整份重写代码，只提交形如：
//   <<<<<<< SEARCH
//   (原代码片段)
//   =======
//   (替换后片段)
//   >>>>>>> REPLACE
//
// 匹配三档（全有或全无，任一块失败整批回滚）：
//   ① 精确字节匹配（唯一）；
//   ② 归一化匹配：逐行 trim 后比对，忽略缩进/CRLF/空行差异；命中位置用原缩进 reindent；
//   ③ 兜底：忽略所有空白字符做单串匹配（对付极端缩进漂移），命中不唯一按 AMBIGUOUS 处理。
// 命中 0 次或 >1 次都返回 NOT_FOUND/AMBIGUOUS，交给上层 Agent 打回 AI 重写补丁。

use crate::error::AppError;
use crate::security;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const OPEN: &str = "<<<<<<< SEARCH";
pub const SEP: &str = "=======";
pub const CLOSE: &str = ">>>>>>> REPLACE";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchBlock {
    pub search: String,
    pub replace: String,
    pub index: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchFailure {
    pub index: usize,
    /// "EMPTY_SEARCH" | "NOT_FOUND" | "AMBIGUOUS"
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyPatchResult {
    pub ok: bool,
    pub new_code: String,
    pub applied: usize,
    pub failures: Vec<PatchFailure>,
}

/// 解析补丁文本为 PatchBlock 序列。
pub fn parse_blocks(text: &str) -> Vec<PatchBlock> {
    let mut out = Vec::new();
    let mut rest = text.to_string();
    loop {
        let start = match rest.find(OPEN) {
            Some(i) => i,
            None => break,
        };
        let after_raw = &rest[start + OPEN.len()..];
        let after = after_raw.trim_start_matches(['\r', '\n']);
        let sep_at = match after.find(SEP) {
            Some(i) => i,
            None => break,
        };
        let search = trim_line_ends(&after[..sep_at]).to_string();
        let body_all_raw = &after[sep_at + SEP.len()..];
        let body_all = body_all_raw.trim_start_matches(['\r', '\n']);
        let close_at = match body_all.find(CLOSE) {
            Some(i) => i,
            None => break,
        };
        let replace = trim_line_ends(&body_all[..close_at]).to_string();
        if !search.trim().is_empty() {
            out.push(PatchBlock {
                search,
                replace,
                index: out.len(),
            });
        }
        rest = body_all[close_at + CLOSE.len()..].to_string();
    }
    out
}

fn trim_line_ends(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut end = bytes.len();
    while end > 0 && (bytes[end - 1] == b'\r' || bytes[end - 1] == b'\n') {
        end -= 1;
    }
    &s[..end]
}

/// 精确匹配出现次数（非重叠）
fn count_exact(haystack: &str, needle: &str) -> usize {
    if needle.is_empty() {
        return 0;
    }
    let mut count = 0usize;
    let mut from = 0usize;
    while let Some(rel) = haystack[from..].find(needle) {
        count += 1;
        from = rel + needle.len() + from;
    }
    count
}

#[derive(Debug)]
struct Located {
    start: usize,
    end: usize,
    /// 空串 = 精确命中（无需 reindent）
    indent: String,
}

/// 归一化匹配：逐行 trim，忽略缩进/行尾空白/空行差异；支持 CRLF 混合
fn find_normalized(haystack: &str, needle: &str) -> Vec<Located> {
    let needle_lines: Vec<&str> = needle
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    if needle_lines.is_empty() {
        return Vec::new();
    }

    struct L {
        start: usize,
        end: usize,
        text: String,
        indent: String,
    }
    let mut lines: Vec<L> = Vec::new();
    let mut offset = 0usize;
    for raw in haystack.split('\n') {
        let has_cr = raw.ends_with('\r');
        let text = if has_cr { &raw[..raw.len() - 1] } else { raw };
        let start = offset;
        let end = offset + text.len();
        let indent_len = text.chars().take_while(|c| c.is_whitespace()).count();
        lines.push(L {
            start,
            end,
            text: text.to_string(),
            indent: text[..indent_len].to_string(),
        });
        offset += raw.len() + 1; // +1 for the '\n'
    }

    let mut hits: Vec<Located> = Vec::new();
    let n = needle_lines.len();
    for i in 0..lines.len() {
        if lines[i].text.trim() != needle_lines[0] {
            continue;
        }
        let mut matched = 0usize;
        let mut last = i;
        let mut ok = true;
        let mut j = i;
        while j < lines.len() && matched < n {
            if lines[j].text.trim().is_empty() {
                j += 1;
                continue;
            }
            if lines[j].text.trim() != needle_lines[matched] {
                ok = false;
                break;
            }
            matched += 1;
            last = j;
            j += 1;
        }
        if ok && matched == n {
            hits.push(Located {
                start: lines[i].start,
                end: lines[last].end,
                indent: lines[i].indent.clone(),
            });
        }
    }
    hits
}

/// 极端兜底：忽略所有空白字符做单串匹配。
///
/// 字符级实现（字符/字节统一，安全处理 UTF-8 中文）：
///   - 去除空白后的 needle / haystack 各转成 char 向量；
///   - 逐字符滑窗比对（允许重叠命中），记录每个非空白字符的字节 span；
///   - 命中范围 = 首字符起点 .. 末字符终点，保证替换后不残留空白。
/// `from` 每轮 +1，天然终止，绝无死循环（修复早期 `from = rel + len` 丢弃累计导致的内存爆炸）。
fn find_whitespace_insensitive(haystack: &str, needle: &str) -> Vec<Located> {
    let needle_chars: Vec<char> = needle.chars().filter(|c| !c.is_whitespace()).collect();
    if needle_chars.is_empty() {
        return Vec::new();
    }
    // 记录每个非空白字符的 (字节起点, 字节终点)
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut byte = 0usize;
    for c in haystack.chars() {
        let blen = c.len_utf8();
        if !c.is_whitespace() {
            spans.push((byte, byte + blen));
        }
        byte += blen;
    }
    let hay_chars: Vec<char> = haystack.chars().filter(|c| !c.is_whitespace()).collect();
    let n = needle_chars.len();
    let mut hits = Vec::new();
    let mut from = 0usize;
    while from + n <= hay_chars.len() {
        if hay_chars[from..from + n] == needle_chars[..] {
            let (sb, _) = spans[from];
            let (_, eb) = spans[from + n - 1];
            hits.push(Located {
                start: sb,
                end: eb,
                indent: String::new(),
            });
        }
        from += 1;
    }
    hits
}

/// 用命中位置的缩进重排 REPLACE 片段
fn reindent(replace: &str, indent: &str) -> String {
    if indent.is_empty() {
        return replace.to_string();
    }
    replace
        .split('\n')
        .map(|l| {
            if l.trim().is_empty() {
                String::new()
            } else {
                let rest = l.trim_start();
                format!("{indent}{rest}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn locate(body: &str, search: &str) -> Result<Located, (String, String)> {
    let exact = count_exact(body, search);
    if exact == 1 {
        let at = body.find(search).unwrap();
        return Ok(Located {
            start: at,
            end: at + search.len(),
            indent: String::new(),
        });
    }
    if exact > 1 {
        return Err((
            "AMBIGUOUS".into(),
            format!("锚点不唯一：SEARCH 片段精确出现 {exact} 次，请补充更多上下文使其唯一"),
        ));
    }
    let normalized = find_normalized(body, search);
    if normalized.len() == 1 {
        return Ok(normalized.into_iter().next().unwrap());
    }
    if normalized.len() > 1 {
        return Err((
            "AMBIGUOUS".into(),
            format!(
                "锚点不唯一：SEARCH 片段在忽略缩进后命中 {} 处，请补充更多上下文",
                normalized.len()
            ),
        ));
    }
    let ins = find_whitespace_insensitive(body, search);
    if ins.len() == 1 {
        return Ok(ins.into_iter().next().unwrap());
    }
    if ins.len() > 1 {
        return Err((
            "AMBIGUOUS".into(),
            format!(
                "锚点不唯一：SEARCH 片段在完全忽略空白后仍命中 {} 处",
                ins.len()
            ),
        ));
    }
    let snippet: String = search
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim()
        .chars()
        .take(80)
        .collect();
    Err((
        "NOT_FOUND".into(),
        format!("找不到 SEARCH 片段「{snippet}」（精确/归一化/忽略空白均未命中）"),
    ))
}

/// 纯函数：全有或全无地应用补丁。
pub fn apply_blocks(original: &str, blocks: &[PatchBlock]) -> ApplyPatchResult {
    if blocks.is_empty() {
        return ApplyPatchResult {
            ok: false,
            new_code: original.to_string(),
            applied: 0,
            failures: vec![PatchFailure {
                index: 0,
                code: "EMPTY_SEARCH".into(),
                message: "没有可应用的补丁块".into(),
            }],
        };
    }
    let mut body = original.to_string();
    let mut failures: Vec<PatchFailure> = Vec::new();
    let mut applied = 0usize;
    for p in blocks {
        if p.search.trim().is_empty() {
            failures.push(PatchFailure {
                index: p.index,
                code: "EMPTY_SEARCH".into(),
                message: "SEARCH 片段为空".into(),
            });
            break;
        }
        match locate(&body, &p.search) {
            Ok(loc) => {
                let replacement = if loc.indent.is_empty() {
                    p.replace.clone()
                } else {
                    reindent(&p.replace, &loc.indent)
                };
                body = format!("{}{}{}", &body[..loc.start], replacement, &body[loc.end..]);
                applied += 1;
            }
            Err((code, message)) => {
                failures.push(PatchFailure {
                    index: p.index,
                    code,
                    message,
                });
                break;
            }
        }
    }
    if !failures.is_empty() {
        return ApplyPatchResult {
            ok: false,
            new_code: original.to_string(),
            applied: 0,
            failures,
        };
    }
    ApplyPatchResult {
        ok: true,
        new_code: body,
        applied,
        failures: Vec::new(),
    }
}

/// 主脑协议 · 模糊匹配补丁（纯函数）：**去除所有空白字符后比对**。
///
/// 这是 `orchestrator::apply_patch` 的主匹配策略（用户点名"重点优化 apply_patch"）：
///   - search 与原文各自去掉全部空白（空格/Tab/换行/CRLF）后做单串匹配；
///   - **唯一命中** → 用原文命中区间的原始范围替换为 replace（保留原文缩进语义），成功；
///   - 命中 >1 次 → `AMBIGUOUS`（错误详情带命中次数，打回主脑补上下文）；
///   - 命中 0 次 → `NOT_FOUND`（错误详情带 search 首行 snippet，打回主脑补上下文）。
///
/// 与 `apply_blocks` 的三档串行匹配不同：本函数**只走模糊档**，语义更贴近
/// 「主脑给的 search 去除空白后唯一匹配才替换」的契约，便于精确反馈错误。
pub fn apply_fuzzy_patch(original: &str, search: &str, replace: &str) -> ApplyPatchResult {
    if search.trim().is_empty() {
        return ApplyPatchResult {
            ok: false,
            new_code: original.to_string(),
            applied: 0,
            failures: vec![PatchFailure {
                index: 0,
                code: "EMPTY_SEARCH".into(),
                message: "SEARCH 片段为空，无法模糊匹配".into(),
            }],
        };
    }
    let hits = find_whitespace_insensitive(original, search);
    if hits.len() == 1 {
        let loc = &hits[0];
        let replacement = if loc.indent.is_empty() {
            replace.to_string()
        } else {
            reindent(replace, &loc.indent)
        };
        let new_code = format!(
            "{}{}{}",
            &original[..loc.start],
            replacement,
            &original[loc.end..]
        );
        return ApplyPatchResult {
            ok: true,
            new_code,
            applied: 1,
            failures: Vec::new(),
        };
    }
    if hits.len() > 1 {
        return ApplyPatchResult {
            ok: false,
            new_code: original.to_string(),
            applied: 0,
            failures: vec![PatchFailure {
                index: 0,
                code: "AMBIGUOUS".into(),
                message: format!(
                    "模糊锚点不唯一：去除全部空白后命中 {} 处，请补充更多上下文使其唯一",
                    hits.len()
                ),
            }],
        };
    }
    // 0 次命中：给出 search 首行 snippet 便于主脑定位
    let snippet: String = search
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim()
        .chars()
        .take(80)
        .collect();
    ApplyPatchResult {
        ok: false,
        new_code: original.to_string(),
        applied: 0,
        failures: vec![PatchFailure {
            index: 0,
            code: "NOT_FOUND".into(),
            message: format!("找不到 SEARCH 片段「{snippet}」（去除全部空白后未命中）"),
        }],
    }
}

// ===================== 逐 hunk Diff 审阅 =====================
//
// 快照 / Git Diff 不再只能「整份接受」或「整轮回滚」：把新旧版本按行拆成独立
// 变更块，每块可单独保留新版（接受）或还原旧版（拒绝），最后一次原子写回。
// 后端重新计算 hunk 并校验当前文件仍等于审阅时的 modified，避免覆盖并发改动。

/// 一个独立变更块；行号为 1 起始，范围在内部按 0 起始半开区间计算。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub index: usize,
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub old_text: String,
    pub new_text: String,
    pub added: usize,
    pub removed: usize,
}

/// 写回结果：kept = 保留新版的块数，restored = 还原旧版的块数。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyDiffHunksResult {
    pub ok: bool,
    pub new_code: String,
    pub kept: usize,
    pub restored: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Copy)]
struct HunkRange {
    old_start: usize,
    old_end: usize,
    new_start: usize,
    new_end: usize,
}

/// 保留换行符拆行，保证拼接结果与原文逐字节一致。
fn split_diff_lines(s: &str) -> Vec<String> {
    if s.is_empty() {
        Vec::new()
    } else {
        s.split_inclusive('\n').map(str::to_string).collect()
    }
}

/// 比对键忽略行尾 CRLF/LF 差异；输出仍使用原始行，避免无意义的整文件变更。
fn diff_line_key(line: &str) -> &str {
    let no_lf = line.strip_suffix('\n').unwrap_or(line);
    no_lf.strip_suffix('\r').unwrap_or(no_lf)
}

/// 行数乘积过大时退化为「公共前后缀 + 中间单块」，避免 LCS 矩阵耗尽内存。
const MAX_LCS_CELLS: usize = 4_000_000;

fn fallback_range(a: &[String], b: &[String]) -> Vec<HunkRange> {
    let mut prefix = 0usize;
    while prefix < a.len()
        && prefix < b.len()
        && diff_line_key(&a[prefix]) == diff_line_key(&b[prefix])
    {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < a.len().saturating_sub(prefix)
        && suffix < b.len().saturating_sub(prefix)
        && diff_line_key(&a[a.len() - 1 - suffix]) == diff_line_key(&b[b.len() - 1 - suffix])
    {
        suffix += 1;
    }
    let old_end = a.len() - suffix;
    let new_end = b.len() - suffix;
    if prefix == old_end && prefix == new_end {
        Vec::new()
    } else {
        vec![HunkRange {
            old_start: prefix,
            old_end,
            new_start: prefix,
            new_end,
        }]
    }
}

#[derive(Debug, Clone, Copy)]
enum DiffOp {
    Equal,
    Delete,
    Insert,
}

/// Myers 语义的行级 LCS 回溯：相同行优先 Equal，否则按后续 LCS 长度选择删/插。
fn diff_ranges(a: &[String], b: &[String]) -> Vec<HunkRange> {
    let n = a.len();
    let m = b.len();
    if n == 0 && m == 0 {
        return Vec::new();
    }
    if n == 0 || m == 0 || n.saturating_mul(m) > MAX_LCS_CELLS {
        return fallback_range(a, b);
    }
    let width = m + 1;
    let mut dp = vec![0u32; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * width + j] = if diff_line_key(&a[i]) == diff_line_key(&b[j]) {
                dp[(i + 1) * width + j + 1] + 1
            } else {
                dp[(i + 1) * width + j].max(dp[i * width + j + 1])
            };
        }
    }
    let mut ops = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if diff_line_key(&a[i]) == diff_line_key(&b[j]) {
            ops.push(DiffOp::Equal);
            i += 1;
            j += 1;
        } else if dp[(i + 1) * width + j] >= dp[i * width + j + 1] {
            ops.push(DiffOp::Delete);
            i += 1;
        } else {
            ops.push(DiffOp::Insert);
            j += 1;
        }
    }
    ops.extend(std::iter::repeat(DiffOp::Delete).take(n - i));
    ops.extend(std::iter::repeat(DiffOp::Insert).take(m - j));

    let mut out = Vec::new();
    let mut cur: Option<HunkRange> = None;
    let (mut old_at, mut new_at) = (0usize, 0usize);
    for op in ops {
        match op {
            DiffOp::Equal => {
                if let Some(h) = cur.take() {
                    out.push(h);
                }
                old_at += 1;
                new_at += 1;
            }
            DiffOp::Delete => {
                let h = cur.get_or_insert(HunkRange {
                    old_start: old_at,
                    old_end: old_at,
                    new_start: new_at,
                    new_end: new_at,
                });
                h.old_end += 1;
                old_at += 1;
            }
            DiffOp::Insert => {
                let h = cur.get_or_insert(HunkRange {
                    old_start: old_at,
                    old_end: old_at,
                    new_start: new_at,
                    new_end: new_at,
                });
                h.new_end += 1;
                new_at += 1;
            }
        }
    }
    if let Some(h) = cur {
        out.push(h);
    }
    out
}

fn to_diff_hunks(a: &[String], b: &[String], ranges: Vec<HunkRange>) -> Vec<DiffHunk> {
    ranges
        .into_iter()
        .enumerate()
        .map(|(index, h)| DiffHunk {
            index,
            old_start: h.old_start + 1,
            old_lines: h.old_end - h.old_start,
            new_start: h.new_start + 1,
            new_lines: h.new_end - h.new_start,
            old_text: a[h.old_start..h.old_end].concat(),
            new_text: b[h.new_start..h.new_end].concat(),
            added: h.new_end - h.new_start,
            removed: h.old_end - h.old_start,
        })
        .collect()
}

/// 纯函数：新旧文本 → 独立变更块。
pub fn compute_hunks(original: &str, modified: &str) -> Vec<DiffHunk> {
    let a = split_diff_lines(original);
    let b = split_diff_lines(modified);
    to_diff_hunks(&a, &b, diff_ranges(&a, &b))
}

/// 纯函数：按决定重建文本。拒绝的 hunk 用旧文本替换，其余保持新文本。
pub fn render_hunk_decisions(original: &str, modified: &str, rejected: &[usize]) -> String {
    let a = split_diff_lines(original);
    let b = split_diff_lines(modified);
    let ranges = diff_ranges(&a, &b);
    let rejected: std::collections::HashSet<usize> = rejected.iter().copied().collect();
    let mut out = String::with_capacity(modified.len());
    let mut cursor = 0usize;
    for (index, h) in ranges.iter().enumerate() {
        out.push_str(&b[cursor..h.new_start].concat());
        if rejected.contains(&index) {
            out.push_str(&a[h.old_start..h.old_end].concat());
        } else {
            out.push_str(&b[h.new_start..h.new_end].concat());
        }
        cursor = h.new_end;
    }
    out.push_str(&b[cursor..].concat());
    out
}

/// 前端 IPC：只读计算 hunk，供 DiffReviewModal 列出逐块决定。
#[tauri::command]
pub fn compute_diff_hunks(original: String, modified: String) -> Vec<DiffHunk> {
    compute_hunks(&original, &modified)
}

/// 前端 IPC：应用逐块决定并写回当前工作区文件。
///
/// `original` / `modified` 是打开审阅时的左右两侧；写回前要求磁盘内容仍等于
/// `modified`，否则返回 `DIFF_CONFLICT`，由前端重新读取后再审，绝不覆盖别人的改动。
#[tauri::command]
pub async fn apply_diff_hunks(
    root: String,
    path: String,
    original: String,
    modified: String,
    rejected: Vec<usize>,
    expect_sha: Option<String>,
) -> Result<ApplyDiffHunksResult, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let target = security::normalize_inside(&root_path, &path)?;
    if !target.is_file() {
        return Err(AppError::new(
            "DIFF_FILE_MISSING",
            format!("目标文件不存在：{path}"),
        ));
    }
    let rel = path.replace('\\', "/");
    let sha_before = super::revision::guard_write(
        &target,
        &rel,
        &expect_sha.map(|sha| {
            vec![super::revision::PathSha {
                path: rel.clone(),
                sha,
            }]
        }),
    )?;
    let current = tokio::fs::read_to_string(&target)
        .await
        .map_err(|e| AppError::internal().with_detail(format!("读取失败：{e}")))?;
    if current != modified {
        return Err(AppError::new(
            "DIFF_CONFLICT",
            "文件在审阅期间已被修改，请关闭后重新打开 Diff",
        ));
    }
    let total = compute_hunks(&original, &modified).len();
    if rejected.iter().any(|i| *i >= total) {
        return Err(AppError::new(
            "DIFF_HUNK_INVALID",
            "变更块序号已失效，请重新审阅",
        ));
    }
    let new_code = render_hunk_decisions(&original, &modified, &rejected);
    if new_code != current {
        tokio::fs::write(&target, &new_code)
            .await
            .map_err(|e| AppError::internal().with_detail(format!("写入失败：{e}")))?;
        super::revision::log_write(&root_path, "apply_diff_hunks", &rel, &sha_before, &target);
    }
    Ok(ApplyDiffHunksResult {
        ok: true,
        new_code,
        kept: total - rejected.len(),
        restored: rejected.len(),
        total,
    })
}

// ===================== 多文件原子编辑（Add / Update / Delete / Move）=====================
//
// 两阶段落盘：先 dry-run 全量验证（读所有涉及文件、校验路径与锚点、检查重复 path），
// 任一失败则一个字节都不写；全部通过后统一「留档 → 写」，覆盖前快照可回滚。
// 比整文件 write_file 覆盖省 token、改动可审、失败原子回退。

/// 多文件补丁的单个操作。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum EditOp {
    /// 更新：在 path 内 search → replace（复用三档匹配，唯一命中才替换）。
    Update {
        path: String,
        search: String,
        replace: String,
    },
    /// 新增文件：path 必须不存在，整文件写入 content。
    Add { path: String, content: String },
    /// 删除文件：path 必须存在。
    Delete { path: String },
    /// 移动 / 重命名：path → to，to 必须不存在。
    Move { path: String, to: String },
}

/// 多文件编辑的失败详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditFailure {
    pub index: usize,
    /// "EMPTY_EDITS" | "PATH_INVALID" | "DUPLICATE_PATH" | "READ_FAILED" |
    /// "NOT_FOUND" | "AMBIGUOUS" | "ALREADY_EXISTS" | "BACKUP_FAILED" | "WRITE_FAILED"
    pub code: String,
    pub message: String,
}

/// 多文件编辑结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiEditResult {
    pub ok: bool,
    pub edited: usize,
    pub failure: Option<EditFailure>,
}

/// 编辑留档根：`%APPDATA%/WebToExeLhm/edit-backups`（区别于 selfedit 自举沙箱，
/// 覆盖主脑编辑用户项目文件的通用回滚点）。
pub fn edit_backup_root() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("edit-backups")
}

/// 多文件原子编辑（两阶段落盘）。
///
/// 阶段 1 dry-run：读所有涉及文件、校验路径与锚点、检查重复 path，全部通过才继续；
/// 阶段 2 落盘：先快照所有将被修改的文件（`backup_base` 提供时），再统一写入。
/// dry-run 任一失败 → 返回失败且**一个字节都不写**（目标文件）。
pub fn apply_multi_file_edits(
    root: &Path,
    edits: &[EditOp],
    backup_base: Option<&Path>,
) -> MultiEditResult {
    if edits.is_empty() {
        return MultiEditResult {
            ok: false,
            edited: 0,
            failure: Some(EditFailure {
                index: 0,
                code: "EMPTY_EDITS".into(),
                message: "没有可应用的编辑操作".into(),
            }),
        };
    }

    // 阶段 1 落地动作（内存，不写文件）。
    enum Planned {
        Write {
            path: PathBuf,
            content: String,
            original: Option<String>,
        },
        Delete {
            path: PathBuf,
            original: String,
        },
        Move {
            from: PathBuf,
            to: PathBuf,
            original: String,
        },
    }

    let mut planned: Vec<Planned> = Vec::new();
    let mut seen_targets: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();

    for (i, edit) in edits.iter().enumerate() {
        let fail = |code: &str, message: String| MultiEditResult {
            ok: false,
            edited: 0,
            failure: Some(EditFailure {
                index: i,
                code: code.into(),
                message,
            }),
        };

        match edit {
            EditOp::Update {
                path,
                search,
                replace,
            } => {
                let target = match security::normalize_inside(root, path) {
                    Ok(t) => t,
                    Err(e) => return fail("PATH_INVALID", e.message.clone()),
                };
                if !seen_targets.insert(target.clone()) {
                    return fail(
                        "DUPLICATE_PATH",
                        format!("同一文件 {path} 被多个操作重复编辑"),
                    );
                }
                let original = match std::fs::read_to_string(&target) {
                    Ok(o) => o,
                    Err(e) => return fail("READ_FAILED", format!("读取 {path} 失败：{e}")),
                };
                match locate(&original, search) {
                    Ok(loc) => {
                        let replacement = if loc.indent.is_empty() {
                            replace.clone()
                        } else {
                            reindent(replace, &loc.indent)
                        };
                        let new_content = format!(
                            "{}{}{}",
                            &original[..loc.start],
                            replacement,
                            &original[loc.end..]
                        );
                        planned.push(Planned::Write {
                            path: target,
                            content: new_content,
                            original: Some(original),
                        });
                    }
                    Err((code, message)) => return fail(&code, message),
                }
            }
            EditOp::Add { path, content } => {
                let target = match security::normalize_inside(root, path) {
                    Ok(t) => t,
                    Err(e) => return fail("PATH_INVALID", e.message.clone()),
                };
                if !seen_targets.insert(target.clone()) {
                    return fail(
                        "DUPLICATE_PATH",
                        format!("同一文件 {path} 被多个操作重复编辑"),
                    );
                }
                if target.exists() {
                    return fail(
                        "ALREADY_EXISTS",
                        format!("目标文件已存在，拒绝覆盖：{path}"),
                    );
                }
                planned.push(Planned::Write {
                    path: target,
                    content: content.clone(),
                    original: None,
                });
            }
            EditOp::Delete { path } => {
                let target = match security::normalize_inside(root, path) {
                    Ok(t) => t,
                    Err(e) => return fail("PATH_INVALID", e.message.clone()),
                };
                if !seen_targets.insert(target.clone()) {
                    return fail(
                        "DUPLICATE_PATH",
                        format!("同一文件 {path} 被多个操作重复编辑"),
                    );
                }
                let original = match std::fs::read_to_string(&target) {
                    Ok(o) => o,
                    Err(e) => return fail("READ_FAILED", format!("读取 {path} 失败：{e}")),
                };
                planned.push(Planned::Delete {
                    path: target,
                    original,
                });
            }
            EditOp::Move { path, to } => {
                let from = match security::normalize_inside(root, path) {
                    Ok(t) => t,
                    Err(e) => return fail("PATH_INVALID", e.message.clone()),
                };
                let dest = match security::normalize_inside(root, to) {
                    Ok(t) => t,
                    Err(e) => return fail("PATH_INVALID", e.message.clone()),
                };
                if from == dest {
                    return fail("PATH_INVALID", format!("移动源与目标相同：{path}"));
                }
                if !seen_targets.insert(from.clone()) || !seen_targets.insert(dest.clone()) {
                    return fail("DUPLICATE_PATH", format!("移动路径冲突：{path} → {to}"));
                }
                if dest.exists() {
                    return fail("ALREADY_EXISTS", format!("移动目标已存在，拒绝覆盖：{to}"));
                }
                let original = match std::fs::read_to_string(&from) {
                    Ok(o) => o,
                    Err(e) => return fail("READ_FAILED", format!("读取 {path} 失败：{e}")),
                };
                planned.push(Planned::Move {
                    from,
                    to: dest,
                    original,
                });
            }
        }
    }

    // 阶段 2：留档（快照将被修改 / 删除 / 移动的文件），再统一写。
    let edited = planned.len();
    if let Some(base) = backup_base {
        for p in &planned {
            let (target, original) = match p {
                Planned::Write {
                    path,
                    original: Some(o),
                    ..
                } => (path, o),
                Planned::Delete { path, original } => (path, original),
                Planned::Move { from, original, .. } => (from, original),
                Planned::Write { original: None, .. } => continue, // Add 新文件不留档
            };
            if write_backup_in(base, target, original).is_err() {
                return MultiEditResult {
                    ok: false,
                    edited: 0,
                    failure: Some(EditFailure {
                        index: 0,
                        code: "BACKUP_FAILED".into(),
                        message: format!("留档失败，已阻断写入：{}", target.display()),
                    }),
                };
            }
        }
    }

    for p in &planned {
        let r = match p {
            Planned::Write { path, content, .. } => {
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                std::fs::write(path, content)
            }
            Planned::Delete { path, .. } => std::fs::remove_file(path),
            Planned::Move { from, to, .. } => std::fs::rename(from, to),
        };
        if let Err(e) = r {
            return MultiEditResult {
                ok: false,
                edited: 0,
                failure: Some(EditFailure {
                    index: 0,
                    code: "WRITE_FAILED".into(),
                    message: format!("写入失败（已留档可回滚）：{e}"),
                }),
            };
        }
    }

    MultiEditResult {
        ok: true,
        edited,
        failure: None,
    }
}

/// 前端 IPC：读取项目内单文件 → 应用补丁 → 成功则回写。
///
/// `backup=true` 且目标位于平台源码根内时（源码自举域），写入前先快照原始内容到
/// 自举沙箱备份库；快照失败即阻断写入——无回滚点的高危自改绝不放行。
#[tauri::command]
pub async fn apply_search_replace(
    root: String,
    path: String,
    patch_text: String,
    backup: Option<bool>,
    // 并发写保护（CAS）：调用方读到的 sha256；None = 老调用方不校验。
    // 补丁命中率很高时（SEARCH 片段在旧版本里仍能匹配），仅靠 SEARCH 兜不住并行覆盖，
    // 所以落盘前再比一次内容指纹。
    expect_sha: Option<String>,
) -> Result<ApplyPatchResult, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let target = security::normalize_inside(&root_path, &path)?;
    if !target.is_file() {
        return Err(AppError::new(
            "PATCH_FILE_MISSING",
            &format!("目标文件不存在：{path}"),
        ));
    }
    let rel = path.replace('\\', "/");
    let sha_before = super::revision::guard_write(
        &target,
        &rel,
        &expect_sha.map(|sha| {
            vec![super::revision::PathSha {
                path: rel.clone(),
                sha,
            }]
        }),
    )?;
    let original = tokio::fs::read_to_string(&target)
        .await
        .map_err(|e| AppError::internal().with_detail(format!("读取失败：{e}")))?;
    // 自举沙箱：仅当显式要求（主脑自改）且目标确在平台源码根内时，先快照原始内容。
    if backup.unwrap_or(false) && is_within_source_root(&target) {
        write_selfedit_backup(&target, &original).map_err(|e| {
            AppError::internal().with_detail(format!("自举沙箱快照失败（已阻断写入）：{e}"))
        })?;
    }
    let blocks = parse_blocks(&patch_text);
    let result = apply_blocks(&original, &blocks);
    if result.ok && result.applied > 0 {
        tokio::fs::write(&target, &result.new_code)
            .await
            .map_err(|e| AppError::internal().with_detail(format!("写入失败：{e}")))?;
        super::revision::log_write(&root_path, "apply_patch", &rel, &sha_before, &target);
    }
    Ok(result)
}

// ===================== Self-Improving 级别四 · 自举沙箱 =====================
// 主脑自改源码前，把目标文件原始内容快照到独立备份库；rollback_self_patch 据此一键还原。
// 采用文件快照而非 git diff：无 git 依赖、不触碰活仓库、跨会话稳定，安全性等价且更简单。

/// 自举沙箱备份根：`%APPDATA%/WebToExeLhm/selfedit-backups`。
fn selfedit_backup_root() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("selfedit-backups")
}

/// FNV-1a 64 位稳定哈希：跨进程/跨 Rust 版本一致（绝不使用 DefaultHasher——
/// 其哈希值不保证跨 release 稳定，而快照槽位必须跨会话可寻址）。
fn stable_hash(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// 目标是否位于平台源码根内（自举域判定；发行版无源码返回 false）。
fn is_within_source_root(target: &Path) -> bool {
    let root = match crate::commands::app::source_root() {
        Some(r) => r,
        None => return false,
    };
    let root = root.canonicalize().unwrap_or(root);
    let t = target
        .canonicalize()
        .unwrap_or_else(|_| target.to_path_buf());
    t.starts_with(&root)
}

/// 备份槽位：对目标完整路径做稳定哈希，避免非法字符/跨目录注入。
fn selfedit_backup_slot(target: &Path) -> PathBuf {
    backup_slot_in(&selfedit_backup_root(), target)
}

/// 写入回滚快照：目标文件原始内容（文件名 = 秒级时间戳，同槽保留历史，倒序取最新）。
fn write_selfedit_backup(target: &Path, original: &str) -> std::io::Result<()> {
    write_backup_in(&selfedit_backup_root(), target, original)
}

/// 读取目标文件的最新快照（按文件名倒序取第一个 .txt）。
fn read_latest_selfedit_backup(target: &Path) -> Option<String> {
    read_latest_backup_in(&selfedit_backup_root(), target)
}

/// 可注入 base 的槽位计算（测试用临时目录）。
fn backup_slot_in(base: &Path, target: &Path) -> PathBuf {
    base.join(format!("{:016x}", stable_hash(&target.to_string_lossy())))
}

/// 可注入 base 的快照写入（测试用临时目录）。
fn write_backup_in(base: &Path, target: &Path, original: &str) -> std::io::Result<()> {
    let slot = backup_slot_in(base, target);
    std::fs::create_dir_all(&slot)?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    std::fs::write(slot.join(format!("{ts}.txt")), original)
}

/// 可注入 base 的最新快照读取（测试用临时目录）。
fn read_latest_backup_in(base: &Path, target: &Path) -> Option<String> {
    let slot = backup_slot_in(base, target);
    let mut names: Vec<String> = std::fs::read_dir(&slot)
        .ok()?
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().map(|x| x == "txt").unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    names.sort_by(|a, b| b.cmp(a));
    let first = names.into_iter().next()?;
    std::fs::read_to_string(slot.join(first)).ok()
}

/// 自举沙箱回滚结果。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfeditRollbackResult {
    pub ok: bool,
    pub path: String,
    pub restored_bytes: usize,
}

/// Self-Improving 级别四 · 自举沙箱：把目标文件还原到最近一次自改前的快照。
/// 仅限平台源码根内的文件（发行版无源码直接拒绝）；还原后一次性清除该文件全部快照。
#[tauri::command]
pub async fn rollback_self_patch(
    root: String,
    path: String,
) -> Result<SelfeditRollbackResult, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let target = security::normalize_inside(&root_path, &path)?;
    if !is_within_source_root(&target) {
        return Err(AppError::new(
            "SELFEDIT_NOT_SOURCE",
            "回滚目标不在平台源码根内（仅源码自举域可回滚）",
        ));
    }
    let snapshot = read_latest_selfedit_backup(&target)
        .ok_or_else(|| AppError::new("SELFEDIT_NO_BACKUP", "该文件没有可回滚的自改快照"))?;
    tokio::fs::write(&target, &snapshot)
        .await
        .map_err(|e| AppError::internal().with_detail(format!("回滚写入失败：{e}")))?;
    // 一次性回滚：清空该文件全部快照，避免旧快照被误用于后续改动。
    let slot = selfedit_backup_slot(&target);
    let _ = std::fs::remove_dir_all(&slot);
    Ok(SelfeditRollbackResult {
        ok: true,
        path,
        restored_bytes: snapshot.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blk(search: &str, replace: &str, index: usize) -> PatchBlock {
        PatchBlock {
            search: search.into(),
            replace: replace.into(),
            index,
        }
    }

    // ---- 逐 hunk Diff：分块 / 拒绝还原 / CRLF 容忍 ----
    #[test]
    fn diff_hunks_split_independent_changes() {
        let old = "a\nb\nc\nd\ne\n";
        let new = "a\nB\nc\nd\ne\nf\n";
        let hunks = compute_hunks(old, new);
        assert_eq!(hunks.len(), 2, "{hunks:?}");
        assert_eq!(hunks[0].old_text, "b\n");
        assert_eq!(hunks[0].new_text, "B\n");
        assert_eq!(hunks[1].old_lines, 0);
        assert_eq!(hunks[1].new_text, "f\n");
        assert_eq!(render_hunk_decisions(old, new, &[]), new);
        assert_eq!(render_hunk_decisions(old, new, &[0]), "a\nb\nc\nd\ne\nf\n");
        assert_eq!(render_hunk_decisions(old, new, &[1]), "a\nB\nc\nd\ne\n");
        assert_eq!(render_hunk_decisions(old, new, &[0, 1]), old);
    }

    #[test]
    fn diff_hunks_delete_can_be_restored() {
        let old = "one\ntwo\nthree\n";
        let new = "one\nthree\n";
        let hunks = compute_hunks(old, new);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].old_text, "two\n");
        assert_eq!(hunks[0].new_lines, 0);
        assert_eq!(render_hunk_decisions(old, new, &[0]), old);
    }

    #[test]
    fn diff_hunks_identical_and_crlf_are_noop() {
        assert!(compute_hunks("a\nb\n", "a\nb\n").is_empty());
        assert!(compute_hunks("a\r\nb\r\n", "a\nb\n").is_empty());
        assert_eq!(render_hunk_decisions("a\r\n", "a\r\n", &[]), "a\r\n");
    }

    #[test]
    fn diff_hunks_no_trailing_newline_roundtrip() {
        let old = "a\nb";
        let new = "a\nc";
        assert_eq!(compute_hunks(old, new).len(), 1);
        assert_eq!(render_hunk_decisions(old, new, &[]), new);
        assert_eq!(render_hunk_decisions(old, new, &[0]), old);
    }

    #[test]
    fn diff_hunks_large_input_falls_back_without_panic() {
        let old = "a\n".repeat(3000);
        let new = format!("{}b\n", old);
        let hunks = compute_hunks(&old, &new);
        assert_eq!(hunks.len(), 1, "超过 LCS 预算时退化为单块");
        assert_eq!(render_hunk_decisions(&old, &new, &[]), new);
        assert_eq!(render_hunk_decisions(&old, &new, &[0]), old);
    }

    #[test]
    fn exact_match_applies() {
        let src = "int main() {\n  return 0;\n}\n";
        let blocks = vec![blk("return 0", "return 42", 0)];
        let r = apply_blocks(src, &blocks);
        assert!(r.ok);
        assert_eq!(r.applied, 1);
        assert!(r.new_code.contains("return 42"));
    }

    #[test]
    fn normalized_indent_drift_still_hits() {
        let src = "  int x = 1;\n";
        let blocks = vec![blk("int x = 1;", "int x = 2;", 0)];
        let r = apply_blocks(src, &blocks);
        assert!(r.ok, "失败：{:?}", r.failures);
        assert_eq!(r.new_code, "  int x = 2;\n");
    }

    #[test]
    fn blank_line_between_still_matches() {
        let src = "a();\n\nb();\n";
        let blocks = vec![blk("a();\nb();", "a();\nc();\nb();", 0)];
        let r = apply_blocks(src, &blocks);
        assert!(r.ok, "失败：{:?}", r.failures);
        assert!(r.new_code.contains("c();"));
    }

    #[test]
    fn multiple_exact_hits_returns_ambiguous_rollback() {
        let src = "x();\nx();\n";
        let blocks = vec![blk("x();", "y();", 0)];
        let r = apply_blocks(src, &blocks);
        assert!(!r.ok);
        assert_eq!(r.failures[0].code, "AMBIGUOUS");
        assert_eq!(r.new_code, src, "失败必须回滚");
    }

    #[test]
    fn not_found_returns_not_found() {
        let src = "int main(){}\n";
        let blocks = vec![blk("float nonsense", "double nonsense", 0)];
        let r = apply_blocks(src, &blocks);
        assert!(!r.ok);
        assert_eq!(r.failures[0].code, "NOT_FOUND");
        assert_eq!(r.new_code, src);
    }

    #[test]
    fn empty_search_returns_empty_search() {
        let src = "abc\n";
        let blocks = vec![blk("   ", "xyz", 0)];
        let r = apply_blocks(src, &blocks);
        assert!(!r.ok);
        assert_eq!(r.failures[0].code, "EMPTY_SEARCH");
    }

    #[test]
    fn sequential_patches_tolerate_line_drift() {
        let src = "line1\nline2\nline3\n";
        let blocks = vec![blk("line1", "AAA\nBBB", 0), blk("line3", "ZZZ", 1)];
        let r = apply_blocks(src, &blocks);
        assert!(r.ok, "失败：{:?}", r.failures);
        assert!(r.new_code.contains("BBB"));
        assert!(r.new_code.contains("ZZZ"));
        assert!(!r.new_code.contains("line3"));
    }

    #[test]
    fn any_block_failure_rolls_back_whole_patch() {
        let src = "aaa\nbbb\nccc\n";
        let blocks = vec![blk("aaa", "AAA", 0), blk("nope", "NOPE", 1)];
        let r = apply_blocks(src, &blocks);
        assert!(!r.ok);
        assert_eq!(r.new_code, src);
        assert_eq!(r.applied, 0);
    }

    #[test]
    fn crlf_source_with_lf_patch_still_hits() {
        let src = "int main() {\r\n  return 0;\r\n}\r\n";
        let blocks = vec![blk("return 0;", "return 1;", 0)];
        let r = apply_blocks(src, &blocks);
        assert!(r.ok, "失败：{:?}", r.failures);
        assert!(r.new_code.contains("return 1;"));
    }

    #[test]
    fn whitespace_insensitive_catches_tab_vs_space_drift() {
        let src = "\tint a = 1;\n";
        let blocks = vec![blk("  int a = 1;", "  int a = 2;", 0)];
        let r = apply_blocks(src, &blocks);
        assert!(r.ok, "失败：{:?}", r.failures);
        assert!(r.new_code.contains("int a = 2;"));
    }

    #[test]
    fn parse_multiple_blocks() {
        let text = "<<<<<<< SEARCH\nold1\n=======\nnew1\n>>>>>>> REPLACE\n<<<<<<< SEARCH\nold2\n=======\nnew2\n>>>>>>> REPLACE";
        let blocks = parse_blocks(text);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].search, "old1");
        assert_eq!(blocks[1].replace, "new2");
    }

    #[test]
    fn parse_unclosed_block_is_dropped() {
        let text = "<<<<<<< SEARCH\nold\n=======\nnew\n";
        let blocks = parse_blocks(text);
        assert_eq!(blocks.len(), 0);
    }

    // ---- apply_fuzzy_patch：去除全部空白后唯一命中 → 替换 ----
    #[test]
    fn fuzzy_unique_hit_replaces() {
        let src = "int main() {\n    int x = 1;\n    return 0;\n}\n";
        // search 与原文缩进/换行完全不同，但去除空白后唯一命中
        let r = apply_fuzzy_patch(src, "  int x = 1;", "  int x = 42;");
        assert!(r.ok, "失败：{:?}", r.failures);
        assert_eq!(r.applied, 1);
        assert!(r.new_code.contains("int x = 42;"));
        assert!(!r.new_code.contains("int x = 1;"));
        // 其余部分保留
        assert!(r.new_code.contains("int main() {"));
        assert!(r.new_code.contains("return 0;"));
    }

    // ---- apply_fuzzy_patch：去除空白后命中多处 → AMBIGUOUS + 详情 ----
    #[test]
    fn fuzzy_ambiguous_returns_detail() {
        let src = "int a = 1;\nint a = 1;\n";
        let r = apply_fuzzy_patch(src, "int a = 1;", "int a = 2;");
        assert!(!r.ok);
        assert_eq!(r.applied, 0);
        assert_eq!(r.failures[0].code, "AMBIGUOUS");
        assert!(
            r.failures[0].message.contains("命中 2 处"),
            "{}",
            r.failures[0].message
        );
    }

    // ---- apply_fuzzy_patch：未命中 → NOT_FOUND + snippet 详情 ----
    #[test]
    fn fuzzy_not_found_returns_snippet() {
        let src = "int main() { return 0; }\n";
        let r = apply_fuzzy_patch(src, "float y = 1;", "float z = 1;");
        assert!(!r.ok);
        assert_eq!(r.failures[0].code, "NOT_FOUND");
        assert!(
            r.failures[0].message.contains("float y = 1;"),
            "{}",
            r.failures[0].message
        );
    }

    // ---- apply_fuzzy_patch：空 search → EMPTY_SEARCH ----
    #[test]
    fn fuzzy_empty_search_rejected() {
        let r = apply_fuzzy_patch("int a = 1;", "   ", "x");
        assert!(!r.ok);
        assert_eq!(r.failures[0].code, "EMPTY_SEARCH");
    }

    // ---- apply_fuzzy_patch：跨行空白差异仍唯一命中（主脑常见）----
    #[test]
    fn fuzzy_cross_line_whitespace_drift() {
        // search 跨行但原文缩进不同 → 去空白后唯一命中
        let src = "int main() {\n    int x = 1;\n    return x;\n}\n";
        let r = apply_fuzzy_patch(src, "int x = 1;\nreturn x;", "int x = 99;\nreturn x;");
        assert!(r.ok, "失败：{:?}", r.failures);
        assert!(r.new_code.contains("int x = 99;"));
    }

    // ---- 自举沙箱：stable_hash 跨调用稳定且不同路径不碰撞 ----
    #[test]
    fn stable_hash_is_deterministic_and_distinct() {
        let a = stable_hash("app/src/memory.rs");
        let b = stable_hash("app/src/memory.rs");
        let c = stable_hash("app/src/agent.ts");
        assert_eq!(a, b, "同一路径哈希必须稳定");
        assert_ne!(a, c, "不同路径哈希应不同");
    }

    // ---- 自举沙箱：快照写入 → 最新读取回环（最新一次覆盖前一次） ----
    #[test]
    fn backup_write_then_read_latest_roundtrip() {
        let base = std::env::temp_dir().join(format!("wte-selfedit-test-{}", stable_hash("x")));
        let target = std::path::Path::new("D:/fake/src/app/src/memory.rs");
        let _ = std::fs::remove_dir_all(&base);
        write_backup_in(&base, target, "v1").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        write_backup_in(&base, target, "v2").unwrap();
        assert_eq!(read_latest_backup_in(&base, target).as_deref(), Some("v2"));
        assert_ne!(
            read_latest_backup_in(&base, target).as_deref(),
            Some("v1"),
            "最新快照应为最后一次写入"
        );
        // 不同路径的槽位互不串扰
        let other = std::path::Path::new("D:/fake/src/app/src/agent.ts");
        assert_eq!(read_latest_backup_in(&base, other), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    // ---- apply_multi_file_edits：多文件原子编辑 ----
    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!(
            "wte-multiedit-{}-{:016x}",
            std::process::id(),
            stable_hash(tag)
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn multiedit_update_two_files_succeeds() {
        let root = tmp_dir("upd2");
        std::fs::write(root.join("a.txt"), "hello\n").unwrap();
        std::fs::write(root.join("b.txt"), "world\n").unwrap();
        let edits = vec![
            EditOp::Update {
                path: "a.txt".into(),
                search: "hello".into(),
                replace: "HELLO".into(),
            },
            EditOp::Update {
                path: "b.txt".into(),
                search: "world".into(),
                replace: "WORLD".into(),
            },
        ];
        let r = apply_multi_file_edits(&root, &edits, None);
        assert!(r.ok, "失败：{:?}", r.failure);
        assert_eq!(r.edited, 2);
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "HELLO\n"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("b.txt")).unwrap(),
            "WORLD\n"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn multiedit_one_failure_writes_nothing() {
        let root = tmp_dir("atomic");
        std::fs::write(root.join("a.txt"), "hello\n").unwrap();
        std::fs::write(root.join("b.txt"), "world\n").unwrap();
        let edits = vec![
            EditOp::Update {
                path: "a.txt".into(),
                search: "hello".into(),
                replace: "HELLO".into(),
            },
            EditOp::Update {
                path: "b.txt".into(),
                search: "NOPE".into(),
                replace: "X".into(),
            },
        ];
        let r = apply_multi_file_edits(&root, &edits, None);
        assert!(!r.ok);
        assert_eq!(r.failure.as_ref().unwrap().code, "NOT_FOUND");
        // 原子性：a.txt 也没被改
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "hello\n"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn multiedit_add_and_move() {
        let root = tmp_dir("addmove");
        std::fs::write(root.join("old.txt"), "old\n").unwrap();
        let edits = vec![
            EditOp::Add {
                path: "new.txt".into(),
                content: "new\n".into(),
            },
            EditOp::Move {
                path: "old.txt".into(),
                to: "renamed.txt".into(),
            },
        ];
        let r = apply_multi_file_edits(&root, &edits, None);
        assert!(r.ok, "失败：{:?}", r.failure);
        assert_eq!(
            std::fs::read_to_string(root.join("new.txt")).unwrap(),
            "new\n"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("renamed.txt")).unwrap(),
            "old\n"
        );
        assert!(!root.join("old.txt").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn multiedit_add_existing_rejected() {
        let root = tmp_dir("addext");
        std::fs::write(root.join("a.txt"), "x\n").unwrap();
        let edits = vec![EditOp::Add {
            path: "a.txt".into(),
            content: "y\n".into(),
        }];
        let r = apply_multi_file_edits(&root, &edits, None);
        assert!(!r.ok);
        assert_eq!(r.failure.as_ref().unwrap().code, "ALREADY_EXISTS");
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "x\n");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn multiedit_backup_restores_original() {
        let root = tmp_dir("bak");
        let base =
            std::env::temp_dir().join(format!("wte-multiedit-bak-{:016x}", stable_hash("bakbase")));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::write(root.join("a.txt"), "v1\n").unwrap();
        let edits = vec![EditOp::Update {
            path: "a.txt".into(),
            search: "v1".into(),
            replace: "v2".into(),
        }];
        let r = apply_multi_file_edits(&root, &edits, Some(&base));
        assert!(r.ok, "失败：{:?}", r.failure);
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "v2\n");
        // 留档读回原内容
        let restored = read_latest_backup_in(&base, &root.join("a.txt")).unwrap();
        assert_eq!(restored, "v1\n");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&base);
    }
}
