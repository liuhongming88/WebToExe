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
fn find_whitespace_insensitive(haystack: &str, needle: &str) -> Vec<Located> {
    let needle_ns: String = needle.chars().filter(|c| !c.is_whitespace()).collect();
    if needle_ns.is_empty() {
        return Vec::new();
    }
    // 记录原文里非空白字符的字节起点
    let mut positions: Vec<usize> = Vec::new();
    let mut byte = 0usize;
    for c in haystack.chars() {
        let blen = c.len_utf8();
        if !c.is_whitespace() {
            positions.push(byte);
        }
        byte += blen;
    }
    let hay_ns: String = haystack.chars().filter(|c| !c.is_whitespace()).collect();
    let mut hits = Vec::new();
    let mut from = 0usize;
    let nchars = needle_ns.chars().count();
    while let Some(rel) = hay_ns[from..].find(&needle_ns) {
        let start_char = from + rel;
        let end_char = start_char + nchars;
        if end_char == 0 || end_char - 1 >= positions.len() {
            break;
        }
        let start_byte = positions[start_char];
        let last_byte = positions[end_char - 1];
        let last_char_len = needle_ns
            .chars()
            .last()
            .map(|c| c.len_utf8())
            .unwrap_or(1);
        let end_byte = last_byte + last_char_len;
        hits.push(Located {
            start: start_byte,
            end: end_byte,
            indent: String::new(),
        });
        from = rel + needle_ns.len();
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

/// 前端 IPC：读取项目内单文件 → 应用补丁 → 成功则回写。
#[tauri::command]
pub async fn apply_search_replace(
    root: String,
    path: String,
    patch_text: String,
) -> Result<ApplyPatchResult, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let target = security::normalize_inside(&root_path, &path)?;
    if !target.is_file() {
        return Err(AppError::new(
            "PATCH_FILE_MISSING",
            &format!("目标文件不存在：{path}"),
        ));
    }
    let original = tokio::fs::read_to_string(&target)
        .await
        .map_err(|e| AppError::internal().with_detail(format!("读取失败：{e}")))?;
    let blocks = parse_blocks(&patch_text);
    let result = apply_blocks(&original, &blocks);
    if result.ok && result.applied > 0 {
        tokio::fs::write(&target, &result.new_code)
            .await
            .map_err(|e| AppError::internal().with_detail(format!("写入失败：{e}")))?;
    }
    Ok(result)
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
}
