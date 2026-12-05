// Report cards — a one-page summary an agent leaves for the user.
//
// The agent writes Markdown with diagram fences (the answer-me-with-html draft
// format); the card window renders it with the vendored renderer in
// app/renderer/vendor/am. Only the draft is stored here, one JSON file per
// card under ~/.koolo-deck/cards/<role>/, newest KEEP_PER_ROLE kept.
//
// Cards replace nothing yet: show_card's modal is untouched. The difference is
// that a card belongs to a role and stays — it does not pop up over the panes,
// it puts a badge on the role's sidebar card and opens in a window of its own
// when the user asks for it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

const KEEP_PER_ROLE: usize = 50;
const TITLE_MAX_CHARS: usize = 80;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    pub role: String,
    pub title: String,
    /// What produced it: "report_done", later "plan".
    pub source: String,
    /// Unix ms.
    pub at: u64,
    /// Empty in listings; only `card_get` carries the draft.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub markdown: String,
}

fn root() -> PathBuf {
    dirs::home_dir().unwrap_or_default().join(".koolo-deck/cards")
}

/// Role and id end up in a path, so neither may climb out of the cards dir.
fn safe_segment(s: &str) -> Result<&str, String> {
    let ok = !s.is_empty()
        && s.len() <= 128
        && !s.starts_with('.')
        && !s.contains(['/', '\\', '\0']);
    if ok {
        Ok(s)
    } else {
        Err(format!("invalid card path segment: {s:?}"))
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn read_card(path: &Path) -> Option<Card> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// Newest first, drafts included.
fn cards_in(dir: &Path) -> Vec<Card> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut cards: Vec<Card> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|p| read_card(&p))
        .collect();
    cards.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| b.id.cmp(&a.id)));
    cards
}

fn title_of(title: &str) -> String {
    let line = title.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    let mut out: String = line.chars().take(TITLE_MAX_CHARS).collect();
    if line.chars().count() > TITLE_MAX_CHARS {
        out.push('…');
    }
    out
}

pub fn save_in(base: &Path, role: &str, title: &str, source: &str, markdown: &str) -> Result<Card, String> {
    let dir = base.join(safe_segment(role)?);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Fixed-width sequence so ids sort as strings in the order they were made,
    // even when several land in the same millisecond.
    let at = now_ms();
    let mut n = 0u32;
    let mut id = format!("{at}-{n:04}");
    while dir.join(format!("{id}.json")).exists() {
        n += 1;
        id = format!("{at}-{n:04}");
    }
    let card = Card {
        id,
        role: role.to_string(),
        title: title_of(title),
        source: source.to_string(),
        at,
        markdown: markdown.to_string(),
    };
    let json = serde_json::to_string_pretty(&card).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(format!("{}.json", card.id)), json).map_err(|e| e.to_string())?;
    for old in cards_in(&dir).into_iter().skip(KEEP_PER_ROLE) {
        let _ = std::fs::remove_file(dir.join(format!("{}.json", old.id)));
    }
    Ok(Card { markdown: String::new(), ..card })
}

/// Store a card and return it without its draft (the shape listings use).
pub fn save(role: &str, title: &str, source: &str, markdown: &str) -> Result<Card, String> {
    save_in(&root(), role, title, source, markdown)
}

fn list_in(base: &Path, role: Option<&str>) -> Vec<Card> {
    let dirs: Vec<PathBuf> = match role {
        Some(r) => match safe_segment(r) {
            Ok(r) => vec![base.join(r)],
            Err(_) => return Vec::new(),
        },
        None => std::fs::read_dir(base)
            .map(|it| it.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect())
            .unwrap_or_default(),
    };
    let mut cards: Vec<Card> = dirs
        .iter()
        .flat_map(|d| cards_in(d))
        .map(|c| Card { markdown: String::new(), ..c })
        .collect();
    cards.sort_by(|a, b| b.at.cmp(&a.at));
    cards
}

/// One card, or every card of the role when `id` is None.
fn delete_in(base: &Path, role: &str, id: Option<&str>) -> Result<(), String> {
    let dir = base.join(safe_segment(role)?);
    let result = match id {
        Some(id) => std::fs::remove_file(dir.join(format!("{}.json", safe_segment(id)?))),
        None => std::fs::remove_dir_all(&dir),
    };
    match result {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn get_in(base: &Path, role: &str, id: &str) -> Result<Card, String> {
    let path = base.join(safe_segment(role)?).join(format!("{}.json", safe_segment(id)?));
    read_card(&path).ok_or_else(|| format!("no card {role}/{id}"))
}

/// Every card's metadata, newest first — or one role's.
#[tauri::command]
pub fn cards_list(role: Option<String>) -> Vec<Card> {
    list_in(&root(), role.as_deref())
}

#[tauri::command]
pub fn card_get(role: String, id: String) -> Result<Card, String> {
    get_in(&root(), &role, &id)
}

/// Delete one card, or all of the role's when `id` is omitted. The sidebar's
/// 📄 counts live in the main window, so it is told to reload them.
#[tauri::command]
pub fn card_delete(app: AppHandle, role: String, id: Option<String>) -> Result<(), String> {
    delete_in(&root(), &role, id.as_deref())?;
    let _ = app.emit("cards-changed", &role);
    Ok(())
}

fn encode_query(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// One window per role. A window that is already open is brought forward and
/// told which card to show, rather than opening a second one.
#[tauri::command]
pub async fn card_open_window(app: AppHandle, role: String, id: Option<String>) -> Result<(), String> {
    safe_segment(&role)?;
    let label = format!(
        "cards-{}",
        role.chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect::<String>()
    );
    if let Some(win) = app.get_webview_window(&label) {
        if let Some(id) = &id {
            let arg = serde_json::to_string(id).map_err(|e| e.to_string())?;
            let _ = win.eval(&format!("window.__crewSelectCard && window.__crewSelectCard({arg})"));
        }
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(());
    }
    let mut url = format!("card.html?role={}", encode_query(&role));
    if let Some(id) = &id {
        url.push_str(&format!("&id={}", encode_query(id)));
    }
    WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title(format!("📄 {role}"))
        // Past the card template's 760px breakpoint, so the desktop layout
        // (sticky table of contents beside the body) is what opens.
        .inner_size(1000.0, 860.0)
        .min_inner_size(420.0, 400.0)
        .resizable(true)
        .focused(true)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("crew-cards-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn saves_lists_and_reads_back() {
        let base = tmp("roundtrip");
        let a = save_in(&base, "crew-dev", "First\nsecond line", "report_done", "# A").unwrap();
        let b = save_in(&base, "crew-dev", "Second", "report_done", "# B").unwrap();
        assert_eq!(a.title, "First");
        assert!(a.markdown.is_empty(), "save returns the listing shape");

        let listed = list_in(&base, Some("crew-dev"));
        assert_eq!(listed.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec![b.id.as_str(), a.id.as_str()]);
        assert!(listed.iter().all(|c| c.markdown.is_empty()));
        assert_eq!(get_in(&base, "crew-dev", &a.id).unwrap().markdown, "# A");
        assert_eq!(list_in(&base, None).len(), 2);
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn keeps_only_the_newest_per_role() {
        let base = tmp("prune");
        for i in 0..(KEEP_PER_ROLE + 3) {
            save_in(&base, "r", &format!("t{i}"), "s", "m").unwrap();
        }
        let listed = list_in(&base, Some("r"));
        assert_eq!(listed.len(), KEEP_PER_ROLE);
        assert_eq!(listed[0].title, format!("t{}", KEEP_PER_ROLE + 2));
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn same_millisecond_cards_keep_their_order() {
        let base = tmp("same-ms");
        let dir = base.join("r");
        std::fs::create_dir_all(&dir).unwrap();
        // Twelve cards stamped with one `at`, as a burst inside a millisecond would be.
        for n in 0..12u32 {
            let c = Card { id: format!("1000-{n:04}"), role: "r".into(), title: format!("t{n}"), source: "s".into(), at: 1000, markdown: String::new() };
            std::fs::write(dir.join(format!("{}.json", c.id)), serde_json::to_string(&c).unwrap()).unwrap();
        }
        let listed = list_in(&base, Some("r"));
        assert_eq!(listed.first().unwrap().title, "t11");
        assert_eq!(listed.last().unwrap().title, "t0");
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn deletes_one_card_or_the_whole_role() {
        let base = tmp("delete");
        let a = save_in(&base, "r", "a", "s", "m").unwrap();
        save_in(&base, "r", "b", "s", "m").unwrap();
        save_in(&base, "other", "c", "s", "m").unwrap();
        delete_in(&base, "r", Some(&a.id)).unwrap();
        assert_eq!(list_in(&base, Some("r")).iter().map(|c| c.title.as_str()).collect::<Vec<_>>(), vec!["b"]);
        delete_in(&base, "r", None).unwrap();
        assert!(list_in(&base, Some("r")).is_empty());
        assert_eq!(list_in(&base, None).len(), 1, "other roles keep theirs");
        delete_in(&base, "r", None).unwrap();
        assert!(delete_in(&base, "..", None).is_err());
        assert!(delete_in(&base, "r", Some("../other")).is_err());
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn refuses_paths_that_leave_the_cards_dir() {
        let base = tmp("paths");
        assert!(save_in(&base, "../etc", "t", "s", "m").is_err());
        assert!(save_in(&base, "a/b", "t", "s", "m").is_err());
        assert!(get_in(&base, "r", "../../x").is_err());
        assert!(list_in(&base, Some("..")).is_empty());
        let _ = std::fs::remove_dir_all(base);
    }
}
