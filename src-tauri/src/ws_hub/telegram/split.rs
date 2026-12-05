//! UTF-8-safe message chunking for Telegram Bot API (`sendMessage` limit is 4096 chars).

pub(super) const TELEGRAM_TEXT_MAX_BYTES: usize = 3800;
pub(super) const TELEGRAM_MAX_CHUNKS: usize = 8;
pub(super) const TELEGRAM_CHUNK_DELAY_MS: u64 = 300;

pub(super) fn split_for_telegram(text: &str) -> Vec<String> {
    if text.len() <= TELEGRAM_TEXT_MAX_BYTES {
        return vec![text.to_string()];
    }

    let chunk_budget = TELEGRAM_TEXT_MAX_BYTES - 10;
    let mut chunks = Vec::new();
    let mut rest = text.trim();
    while !rest.is_empty() && chunks.len() < TELEGRAM_MAX_CHUNKS {
        let prefix_chars = longest_prefix_within_budget(rest, chunk_budget);
        if prefix_chars >= rest.chars().count() {
            chunks.push(rest.to_string());
            rest = "";
            break;
        }
        let split_chars = find_natural_split(rest, prefix_chars);
        let split_bytes = char_to_byte(rest, split_chars);
        chunks.push(rest[..split_bytes].trim_end().to_string());
        rest = rest[split_bytes..].trim_start();
    }

    if !rest.is_empty() {
        let notice = format!(
            "[too long — {} bytes, would need {}+ parts, suppressed to avoid flooding]\n\nHead preview:\n",
            text.len(),
            chunks.len() + 1
        );
        let tail = "\n…(check local terminal for full message)";
        let budget = TELEGRAM_TEXT_MAX_BYTES.saturating_sub(notice.len() + tail.len());
        let head_chars = longest_prefix_within_budget(text, budget);
        let head_bytes = char_to_byte(text, head_chars);
        return vec![format!(
            "{}{}{}",
            notice,
            text[..head_bytes].trim_end(),
            tail
        )];
    }

    if chunks.len() == 1 {
        return chunks;
    }
    let total = chunks.len();
    chunks
        .into_iter()
        .enumerate()
        .map(|(idx, chunk)| format!("[{}/{}] {}", idx + 1, total, chunk))
        .collect()
}

fn char_to_byte(text: &str, char_idx: usize) -> usize {
    text.char_indices()
        .nth(char_idx)
        .map(|(i, _)| i)
        .unwrap_or(text.len())
}

fn longest_prefix_within_budget(text: &str, budget: usize) -> usize {
    if text.len() <= budget {
        return text.chars().count();
    }
    let total = text.chars().count();
    let mut lo = 0;
    let mut hi = total;
    while lo < hi {
        let mid = (lo + hi + 1) >> 1;
        if char_to_byte(text, mid) <= budget {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    lo
}

fn find_natural_split(text: &str, max_chars: usize) -> usize {
    const MIN_FRACTION: f64 = 0.6;
    let min_chars = ((max_chars as f64) * MIN_FRACTION).floor() as usize;
    let chars: Vec<char> = text.chars().collect();
    let upper = max_chars.min(chars.len());
    let window = &chars[..upper];

    if let Some(end) = scan_boundaries(window, min_chars, |i, cs| {
        if i + 1 < cs.len() && cs[i] == '\n' && cs[i + 1] == '\n' {
            Some(i + 2)
        } else {
            None
        }
    }) {
        return end;
    }
    if let Some(end) = scan_boundaries(window, min_chars, |i, cs| {
        if cs[i] == '\n' {
            Some(i + 1)
        } else {
            None
        }
    }) {
        return end;
    }
    if let Some(end) = scan_boundaries(window, min_chars, |i, cs| {
        let c = cs[i];
        if matches!(c, '。' | '！' | '？' | '.' | '!' | '?')
            && i + 1 < cs.len()
            && cs[i + 1].is_whitespace()
        {
            Some(i + 2)
        } else {
            None
        }
    }) {
        return end;
    }
    if let Some(end) = scan_boundaries(window, min_chars, |i, cs| {
        if cs[i].is_whitespace() {
            Some(i + 1)
        } else {
            None
        }
    }) {
        return end;
    }
    max_chars
}

fn scan_boundaries<F>(chars: &[char], min_chars: usize, mut matcher: F) -> Option<usize>
where
    F: FnMut(usize, &[char]) -> Option<usize>,
{
    let mut best = None;
    for i in 0..chars.len() {
        if let Some(end) = matcher(i, chars) {
            if end >= min_chars && end <= chars.len() {
                best = Some(end);
            }
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_short_text_single_part() {
        assert_eq!(split_for_telegram("hello"), vec!["hello"]);
    }

    #[test]
    fn keeps_utf8_chunks_under_limit() {
        let cjk = "測試".repeat(TELEGRAM_TEXT_MAX_BYTES / 3);
        let parts = split_for_telegram(&cjk);
        assert!(parts.len() > 1);
        for part in &parts {
            assert!(part.len() <= TELEGRAM_TEXT_MAX_BYTES);
        }
        assert!(parts[0].starts_with("[1/"));
    }

    #[test]
    fn suppresses_excessive_output() {
        let huge = "x".repeat(TELEGRAM_TEXT_MAX_BYTES * (TELEGRAM_MAX_CHUNKS + 2));
        let parts = split_for_telegram(&huge);
        assert_eq!(parts.len(), 1);
        assert!(parts[0].contains("suppressed to avoid flooding"));
        assert!(parts[0].len() <= TELEGRAM_TEXT_MAX_BYTES);
    }
}
