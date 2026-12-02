//! 本地语义代码索引：符号、路径与代码块统一分词，使用 BM25 为 RAG 选择相关文件。
//! 不依赖外部向量服务；缓存位于平台私有目录，项目源码目录始终只读。

use crate::error::AppError;
use crate::security;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const CHUNK_LINES: usize = 80;
const CHUNK_OVERLAP: usize = 12;
const MAX_INDEX_FILE_BYTES: u64 = 256 * 1024;
const MAX_INDEX_CHUNKS: usize = 30_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodeIndexHit {
    pub path: String,
    pub line: usize,
    pub end_line: usize,
    pub score: f64,
    pub excerpt: String,
    pub symbols: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeIndexSearch {
    pub files: Vec<String>,
    pub hits: Vec<CodeIndexHit>,
    pub indexed_files: usize,
    pub indexed_chunks: usize,
    pub reused_files: usize,
    pub cache_hit: bool,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexChunk {
    start_line: usize,
    end_line: usize,
    text: String,
    terms: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexFile {
    path: String,
    bytes: usize,
    modified_ns: u64,
    symbols: Vec<String>,
    chunks: Vec<IndexChunk>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodeIndex {
    root: String,
    files: Vec<IndexFile>,
}

static INDEX_CACHE: OnceLock<Mutex<HashMap<String, CodeIndex>>> = OnceLock::new();

fn index_cache() -> &'static Mutex<HashMap<String, CodeIndex>> {
    INDEX_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn modified_ns(path: &Path) -> u64 {
    path.metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn cache_path(root: &Path) -> PathBuf {
    let normalized = root.to_string_lossy().replace('\\', "/").to_lowercase();
    let hash = crate::commands::revision::sha_of_bytes(normalized.as_bytes());
    crate::toolchain::manager::app_data_root()
        .join("code-index")
        .join(format!("{hash}.json"))
}

fn load_cached(root: &Path, key: &str) -> Option<CodeIndex> {
    let mut cache = index_cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(index) = cache.get(key) {
        return Some(index.clone());
    }
    let root_text = root.to_string_lossy().to_string();
    let index = std::fs::read(cache_path(root))
        .ok()
        .and_then(|raw| serde_json::from_slice::<CodeIndex>(&raw).ok())
        .filter(|index| index.root == root_text);
    if let Some(index) = &index {
        cache.insert(key.to_string(), index.clone());
    }
    index
}

fn save_cached(root: &Path, key: &str, index: CodeIndex) {
    let path = cache_path(root);
    if let Some(dir) = path.parent() {
        if std::fs::create_dir_all(dir).is_ok() {
            let tmp = dir.join(format!(".index-{}.tmp", uuid::Uuid::new_v4()));
            if let Ok(raw) = serde_json::to_vec(&index) {
                if std::fs::write(&tmp, raw).is_ok() {
                    std::fs::rename(&tmp, &path).ok();
                }
            }
            std::fs::remove_file(&tmp).ok();
        }
    }
    index_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key.to_string(), index);
}

fn push_ascii_word(word: &str, out: &mut Vec<String>) {
    if word.is_empty() {
        return;
    }
    let lower = word.to_ascii_lowercase();
    out.push(lower.clone());
    let chars: Vec<char> = word.chars().collect();
    let mut start = 0usize;
    for i in 1..chars.len() {
        let previous = chars[i - 1];
        let current = chars[i];
        let next_is_lower = chars
            .get(i + 1)
            .map(|c| c.is_ascii_lowercase())
            .unwrap_or(false);
        let boundary = current.is_ascii_uppercase()
            && (previous.is_ascii_lowercase()
                || previous.is_ascii_digit()
                || (previous.is_ascii_uppercase() && next_is_lower));
        if boundary {
            let part: String = chars[start..i].iter().collect();
            if part.len() > 1 {
                out.push(part.to_ascii_lowercase());
            }
            start = i;
        }
    }
    if start > 0 {
        let part: String = chars[start..].iter().collect();
        if part.len() > 1 {
            out.push(part.to_ascii_lowercase());
        }
    }
}

fn push_wide_word(word: &[char], out: &mut Vec<String>) {
    if word.is_empty() {
        return;
    }
    out.push(word.iter().collect::<String>().to_lowercase());
    // 中文等无空格语言按相邻二元词组建索引，使「退款」能命中「处理退款请求」。
    if word.len() > 1 {
        for pair in word.windows(2) {
            out.push(pair.iter().collect::<String>().to_lowercase());
        }
    }
}

fn tokenize(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut ascii = String::new();
    let mut wide = Vec::new();
    for c in text.chars() {
        if c.is_ascii_alphanumeric() {
            if !wide.is_empty() {
                push_wide_word(&wide, &mut out);
                wide.clear();
            }
            ascii.push(c);
        } else if !c.is_ascii() && c.is_alphanumeric() {
            if !ascii.is_empty() {
                push_ascii_word(&ascii, &mut out);
                ascii.clear();
            }
            wide.push(c);
        } else {
            if !ascii.is_empty() {
                push_ascii_word(&ascii, &mut out);
                ascii.clear();
            }
            if !wide.is_empty() {
                push_wide_word(&wide, &mut out);
                wide.clear();
            }
        }
    }
    if !ascii.is_empty() {
        push_ascii_word(&ascii, &mut out);
    }
    if !wide.is_empty() {
        push_wide_word(&wide, &mut out);
    }
    out
}

fn term_frequencies(text: &str) -> BTreeMap<String, u32> {
    let mut terms = BTreeMap::new();
    for token in tokenize(text) {
        *terms.entry(token).or_insert(0) += 1;
    }
    terms
}

fn index_file(root: &Path, rel: String, bytes: usize, modified_ns: u64) -> Option<IndexFile> {
    let path = security::normalize_inside(root, &rel).ok()?;
    let file = std::fs::File::open(path).ok()?;
    let mut raw = Vec::new();
    file.take(MAX_INDEX_FILE_BYTES).read_to_end(&mut raw).ok()?;
    let code = String::from_utf8_lossy(&raw);
    let symbols = super::project::extract_signatures(&code);
    let lines: Vec<&str> = code.lines().collect();
    let mut chunks = Vec::new();
    let mut start = 0usize;
    while start < lines.len() {
        let end = (start + CHUNK_LINES).min(lines.len());
        let text = lines[start..end].join("\n");
        let terms = term_frequencies(&format!("{rel}\n{text}"));
        chunks.push(IndexChunk {
            start_line: start + 1,
            end_line: end,
            text,
            terms,
        });
        if end == lines.len() {
            break;
        }
        start = end.saturating_sub(CHUNK_OVERLAP);
    }
    Some(IndexFile {
        path: rel,
        bytes,
        modified_ns,
        symbols,
        chunks,
    })
}

fn is_query_stopword(term: &str) -> bool {
    matches!(
        term,
        "这个"
            | "一个"
            | "需要"
            | "实现"
            | "功能"
            | "修改"
            | "代码"
            | "文件"
            | "项目"
            | "用户"
            | "通过"
            | "进行"
            | "支持"
            | "the"
            | "and"
            | "for"
            | "with"
    )
}

fn rank(index: &CodeIndex, query: &str, limit: usize) -> Vec<CodeIndexHit> {
    let query_terms: BTreeSet<String> = tokenize(query)
        .into_iter()
        .filter(|term| !is_query_stopword(term))
        .collect();
    if query_terms.is_empty() {
        return Vec::new();
    }
    let chunks: Vec<(&IndexFile, &IndexChunk)> = index
        .files
        .iter()
        .flat_map(|file| file.chunks.iter().map(move |chunk| (file, chunk)))
        .collect();
    let total = chunks.len();
    if total == 0 {
        return Vec::new();
    }
    let average_len = chunks
        .iter()
        .map(|(_, chunk)| chunk.terms.values().sum::<u32>() as f64)
        .sum::<f64>()
        / total as f64;
    let mut document_frequency = BTreeMap::new();
    for term in &query_terms {
        let df = chunks
            .iter()
            .filter(|(_, chunk)| chunk.terms.contains_key(term))
            .count();
        document_frequency.insert(term, df);
    }

    let mut best_by_file: HashMap<String, CodeIndexHit> = HashMap::new();
    for (file, chunk) in chunks {
        let doc_len = chunk.terms.values().sum::<u32>() as f64;
        let mut score = 0.0;
        for term in &query_terms {
            let Some(tf) = chunk.terms.get(term).copied() else {
                continue;
            };
            let df = document_frequency.get(term).copied().unwrap_or(0);
            let idf = (((total - df) as f64 + 0.5) / (df as f64 + 0.5) + 1.0).ln();
            let denominator = tf as f64 + 1.5 * (0.25 + 0.75 * doc_len / average_len.max(1.0));
            score += idf * (tf as f64 * 2.5 / denominator);
        }
        if score <= 0.0 {
            continue;
        }
        let hit = CodeIndexHit {
            path: file.path.clone(),
            line: chunk.start_line,
            end_line: chunk.end_line,
            score,
            excerpt: chunk.text.chars().take(1_200).collect(),
            symbols: file.symbols.iter().take(8).cloned().collect(),
        };
        if best_by_file
            .get(&file.path)
            .map(|old| score > old.score)
            .unwrap_or(true)
        {
            best_by_file.insert(file.path.clone(), hit);
        }
    }
    let mut hits: Vec<CodeIndexHit> = best_by_file.into_values().collect();
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
    });
    hits.truncate(limit.clamp(1, 32));
    hits
}

/// 公共检索边界：只读扫描项目；未变化文件复用缓存，变更文件单独重建。
pub fn search_index(root: &Path, query: &str, limit: usize) -> Result<CodeIndexSearch, AppError> {
    let root = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let key = root.to_string_lossy().replace('\\', "/").to_lowercase();
    let entries = super::project::scan_project_file_list(&root);
    let old = load_cached(&root, &key).unwrap_or_default();
    let old_count = old.files.len();
    let mut old_files: HashMap<String, IndexFile> = old
        .files
        .into_iter()
        .map(|file| (file.path.clone(), file))
        .collect();
    let mut files = Vec::new();
    let mut chunks = 0usize;
    let mut reused_files = 0usize;
    let mut truncated = false;

    for (rel, bytes) in entries {
        let modified = modified_ns(&root.join(&rel));
        let cached = old_files
            .remove(&rel)
            .filter(|file| file.bytes == bytes && file.modified_ns == modified && modified != 0);
        let file = if let Some(file) = cached {
            reused_files += 1;
            Some(file)
        } else if chunks >= MAX_INDEX_CHUNKS {
            truncated = true;
            None
        } else {
            index_file(&root, rel, bytes, modified)
        };
        if let Some(file) = file {
            if chunks + file.chunks.len() > MAX_INDEX_CHUNKS {
                truncated = true;
                continue;
            }
            chunks += file.chunks.len();
            files.push(file);
        }
    }
    let cache_hit = !files.is_empty() && reused_files == files.len() && old_count == files.len();
    let index = CodeIndex {
        root: root.to_string_lossy().to_string(),
        files,
    };
    let hits = rank(&index, query, limit);
    let result = CodeIndexSearch {
        files: hits.iter().map(|hit| hit.path.clone()).collect(),
        hits,
        indexed_files: index.files.len(),
        indexed_chunks: chunks,
        reused_files,
        cache_hit,
        truncated,
    };
    save_cached(&root, &key, index);
    Ok(result)
}

/// search_project_code({ root, query, limit? })：Tauri 边界负责项目根安全校验。
#[tauri::command]
pub async fn search_project_code(
    root: String,
    query: String,
    limit: Option<usize>,
) -> Result<CodeIndexSearch, AppError> {
    let root = security::validate_project_root(&root)?;
    tokio::task::spawn_blocking(move || search_index(&root, &query, limit.unwrap_or(8)))
        .await
        .map_err(|e| AppError::internal().with_detail(format!("代码索引线程异常：{e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_relevant_code_beyond_path_and_signatures() {
        let root = std::env::temp_dir().join(format!("wte-code-index-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("src")).expect("mkdir");
        std::fs::write(
            root.join("src/alpha.rs"),
            "pub fn execute() {\n    let invoice_reconciliation = true;\n    println!(\"{}\", invoice_reconciliation);\n}\n",
        )
        .expect("write alpha");
        std::fs::write(
            root.join("src/beta.rs"),
            "pub fn render() {\n    println!(\"ready\");\n}\n",
        )
        .expect("write beta");

        let result = search_index(&root, "invoice_reconciliation", 8).expect("search index");
        assert_eq!(
            result.files.first().map(String::as_str),
            Some("src/alpha.rs")
        );
        assert_eq!(result.hits[0].line, 1, "命中代码块应带真实起始行");
        assert!(result.hits[0].excerpt.contains("invoice_reconciliation"));
        assert!(result.indexed_files >= 2);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn reuses_persistent_cache_and_reindexes_only_changes() {
        let root = std::env::temp_dir().join(format!("wte-code-cache-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("src")).expect("mkdir");
        std::fs::write(root.join("src/alpha.rs"), "pub fn alpha() {}\n").expect("write alpha");
        std::fs::write(root.join("src/beta.rs"), "pub fn beta() {}\n").expect("write beta");

        search_index(&root, "alpha", 8).expect("initial index");
        index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let cached = search_index(&root, "alpha", 8).expect("disk cache");
        assert!(cached.cache_hit, "未变化文件应从持久缓存恢复");
        assert_eq!(cached.reused_files, 2);

        std::fs::write(
            root.join("src/alpha.rs"),
            "pub fn alpha() {\n    // 处理退款请求\n    let settlement_gateway = true;\n    println!(\"{settlement_gateway}\");\n}\n",
        )
        .expect("modify alpha");
        let changed = search_index(&root, "退款", 8).expect("changed index");
        assert_eq!(
            changed.files.first().map(String::as_str),
            Some("src/alpha.rs")
        );
        assert_eq!(changed.reused_files, 1, "beta 未变化，不应重新建块");
        assert!(!changed.cache_hit);
        std::fs::remove_dir_all(&root).ok();
    }
}
