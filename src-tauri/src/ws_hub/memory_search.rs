// Auto-memory selective retrieval. 1:1 port of pty-server/memory-search.ts.
// BM25-shaped scoring over MEMORY.md index entries.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

pub struct IndexEntry {
    pub title: String,
    pub file: String,
    pub description: String,
    pub full_path: PathBuf,
}

pub fn parse_memory_index(auto_mem_dir: &Path) -> Vec<IndexEntry> {
    let index_path = auto_mem_dir.join("MEMORY.md");
    let raw = match fs::read_to_string(&index_path) {
        Ok(s) => s,
        Err(_) => return vec![],
    };
    let mut out = Vec::new();
    for line in raw.lines() {
        if let Some(entry) = parse_index_line(line, auto_mem_dir) {
            out.push(entry);
        }
    }
    out
}

fn parse_index_line(line: &str, dir: &Path) -> Option<IndexEntry> {
    // Match `- [Title](file.md) — description` (also -- and - as separator)
    let line = line.trim_start();
    if !line.starts_with("- [") {
        return None;
    }
    let after_bracket = line.strip_prefix("- [")?;
    let close_title = after_bracket.find("](")?;
    let title = after_bracket[..close_title].trim().to_string();
    // `](` is already consumed here; stripping another `(` failed every line,
    // so search silently fell back to filenames only.
    let after_url = &after_bracket[close_title + 2..];
    let close_url = after_url.find(')')?;
    let file = after_url[..close_url].trim().to_string();
    if !file.ends_with(".md") {
        return None;
    }
    let rest = after_url[close_url + 1..].trim();
    // Strip em-dash / -- / - separator
    let description = rest
        .strip_prefix('\u{2014}')
        .or_else(|| rest.strip_prefix("--"))
        .or_else(|| rest.strip_prefix('-'))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let full_path = dir.join(&file);
    if !full_path.exists() {
        return None;
    }
    Some(IndexEntry {
        title,
        file,
        description,
        full_path,
    })
}

pub fn list_memory_files(auto_mem_dir: &Path) -> Vec<IndexEntry> {
    let entries = match fs::read_dir(auto_mem_dir) {
        Ok(e) => e,
        Err(_) => return vec![],
    };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().to_str().map(String::from))
        .filter(|n| n.ends_with(".md") && n != "MEMORY.md")
        .collect();
    names.sort();
    let mut out = Vec::new();
    for name in names {
        let full_path = auto_mem_dir.join(&name);
        if !full_path.is_file() {
            continue;
        }
        out.push(IndexEntry {
            title: name.trim_end_matches(".md").replace('_', " "),
            file: name,
            description: String::new(),
            full_path,
        });
    }
    out
}

fn tokenize(s: &str) -> Vec<String> {
    let lower = s.to_lowercase();
    let mut tokens = Vec::new();
    // ASCII word tokens
    for t in lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '_') {
        if t.len() >= 2 {
            tokens.push(t.to_string());
        }
    }
    // CJK bigrams
    let cjk: String = lower
        .chars()
        .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        .collect();
    let chars: Vec<char> = cjk.chars().collect();
    if chars.len() == 1 {
        tokens.push(chars.iter().collect());
    } else if chars.len() > 1 {
        for i in 0..chars.len() - 1 {
            tokens.push(format!("{}{}", chars[i], chars[i + 1]));
        }
    }
    tokens
}

pub struct ScoredEntry {
    pub entry: IndexEntry,
    pub score: f64,
}

pub fn score_entries(entries: &[IndexEntry], query: &str) -> Vec<ScoredEntry> {
    let q_tokens = tokenize(query);
    if q_tokens.is_empty() {
        return entries
            .iter()
            .map(|e| ScoredEntry {
                entry: clone_entry(e),
                score: 0.0,
            })
            .collect();
    }
    let n = entries.len() as f64;
    let mut df: HashMap<String, u32> = HashMap::new();
    let entry_tokens: Vec<HashSet<String>> = entries
        .iter()
        .map(|e| {
            let combined = format!("{} {} {}", e.title, e.description, e.file);
            let t: HashSet<String> = tokenize(&combined).into_iter().collect();
            for tok in &t {
                *df.entry(tok.clone()).or_insert(0) += 1;
            }
            t
        })
        .collect();

    let mut out = Vec::with_capacity(entries.len());
    for (i, entry) in entries.iter().enumerate() {
        let tokens = &entry_tokens[i];
        let mut score = 0.0;
        for qt in &q_tokens {
            let df_val = *df.get(qt).unwrap_or(&0) as f64;
            let idf = (1.0 + n / (1.0 + df_val)).ln();
            if tokens.contains(qt) {
                score += 1.0 * idf;
                continue;
            }
            // Fuzzy: substring containment in either direction
            let mut fuzzy: f64 = 0.0;
            for t in tokens {
                if t.len() >= 4 && qt.len() >= 4 && (t.contains(qt) || qt.contains(t)) {
                    fuzzy = fuzzy.max(0.5);
                }
            }
            score += fuzzy * idf;
        }
        out.push(ScoredEntry {
            entry: clone_entry(entry),
            score,
        });
    }
    out
}

fn clone_entry(e: &IndexEntry) -> IndexEntry {
    IndexEntry {
        title: e.title.clone(),
        file: e.file.clone(),
        description: e.description.clone(),
        full_path: e.full_path.clone(),
    }
}

/// Index entries plus any .md file the index forgot to list.
fn auto_memory_corpus(auto_mem_dir: &Path) -> Vec<IndexEntry> {
    let indexed = parse_memory_index(auto_mem_dir);
    let indexed_files: HashSet<String> = indexed.iter().map(|e| e.file.clone()).collect();
    let fallback: Vec<IndexEntry> = list_memory_files(auto_mem_dir)
        .into_iter()
        .filter(|e| !indexed_files.contains(&e.file))
        .collect();
    let mut corpus: Vec<IndexEntry> = indexed;
    corpus.extend(fallback);
    corpus
}

fn rank(corpus: &[IndexEntry], query: &str, top_k: usize, min_score: f64) -> Vec<ScoredEntry> {
    if corpus.is_empty() {
        return vec![];
    }
    let mut scored = score_entries(corpus, query);
    scored.retain(|s| s.score > min_score);
    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    scored.truncate(top_k);
    scored
}

pub fn search_auto_memory(auto_mem_dir: &Path, query: &str, top_k: usize) -> Vec<ScoredEntry> {
    rank(&auto_memory_corpus(auto_mem_dir), query, top_k, 0.01)
}

/// Each `- ` line of a remember()-style file is one memory. The systemContext
/// block is the same protocol boilerplate copied into every role file, so it
/// is left out — it would match every query about messaging.
pub fn list_memory_lines(path: &Path) -> Vec<IndexEntry> {
    let Ok(raw) = fs::read_to_string(path) else {
        return vec![];
    };
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("memory.md");
    let mut out = Vec::new();
    let mut in_context = false;
    for (i, line) in raw.lines().enumerate() {
        if line.contains("<!-- BEGIN systemContext") {
            in_context = true;
            continue;
        }
        if line.contains("<!-- END systemContext") {
            in_context = false;
            continue;
        }
        if in_context {
            continue;
        }
        let Some(text) = line.strip_prefix("- ").map(str::trim) else {
            continue;
        };
        if text.is_empty() {
            continue;
        }
        out.push(IndexEntry {
            title: String::new(),
            file: format!("{name}#L{}", i + 1),
            description: text.to_string(),
            full_path: path.to_path_buf(),
        });
    }
    out
}

/// Below this a cross-project hit is more likely noise than an answer.
/// Measured 2026-10-15 on ~900 entries: unanswerable queries topped out at
/// 6–11, real answers at 12.5+. idf grows with the corpus, so revisit if the
/// memory count changes by an order of magnitude.
pub const CROSS_MIN_SCORE: f64 = 8.0;

/// Search every other role's and project's memory. Callers return these as
/// index lines, not file bodies, so a wider search does not mean a bigger
/// context.
pub fn search_cross(
    auto_mem_dirs: &[PathBuf],
    line_files: &[PathBuf],
    query: &str,
    top_k: usize,
) -> Vec<ScoredEntry> {
    let mut corpus = Vec::new();
    for dir in auto_mem_dirs {
        corpus.extend(auto_memory_corpus(dir));
    }
    for file in line_files {
        corpus.extend(list_memory_lines(file));
    }
    rank(&corpus, query, top_k, CROSS_MIN_SCORE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_lines_skip_the_system_context_block() {
        let dir = std::env::temp_dir().join(format!("crew-memlines-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("worker.md");
        fs::write(
            &path,
            "# worker memory\n\n<!-- BEGIN systemContext -->\n- boot → recall()\n<!-- END systemContext -->\n\n- 2026-10-01 [gotcha] zsh eats --include\n-\n",
        )
        .unwrap();
        let lines = list_memory_lines(&path);
        fs::remove_dir_all(&dir).ok();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].file, "worker.md#L7");
        assert_eq!(lines[0].description, "2026-10-01 [gotcha] zsh eats --include");
    }

    #[test]
    fn index_lines_keep_their_description() {
        let dir = std::env::temp_dir().join(format!("crew-memindex-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("gotcha_zsh.md"), "body").unwrap();
        fs::write(dir.join("MEMORY.md"), "- [zsh eats grep](gotcha_zsh.md) — unquoted --include aborts the command\n").unwrap();
        let entries = parse_memory_index(&dir);
        fs::remove_dir_all(&dir).ok();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].title, "zsh eats grep");
        assert_eq!(entries[0].file, "gotcha_zsh.md");
        assert_eq!(entries[0].description, "unquoted --include aborts the command");
    }
}
