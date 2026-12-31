use crate::dedup;
use crate::models::{
    app_settings_default, clamp_card_size, es, normalize_stored_card_size, AppSettings,
    SettingsPatch,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS cards (
    id TEXT PRIMARY KEY,
    prompt TEXT NOT NULL DEFAULT '',
    negative_prompt TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    rating INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    cover_image_id TEXT,
    loras TEXT NOT NULL DEFAULT '[]',
    variants_json TEXT NOT NULL DEFAULT '[]',
    group_id TEXT,
    author TEXT,
    checkpoint TEXT,
    base_model TEXT NOT NULL DEFAULT '',
    meta_json TEXT NOT NULL DEFAULT '[]',
    workflow_summary TEXT NOT NULL DEFAULT '',
    source_key TEXT,
    text_hash TEXT,
    pinned INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '',
    icon TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_groups_sort ON groups(is_default DESC, sort, name);
CREATE TABLE IF NOT EXISTS card_images (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    file TEXT NOT NULL,
    thumb TEXT NOT NULL,
    original TEXT,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_images_card ON card_images(card_id, sort);
CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS card_tags (
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (card_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_card_tags_tag ON card_tags(tag_id);
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
-- LoRA shelf: a parallel library with its own groups and tags.
CREATE TABLE IF NOT EXISTS loras (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    base_model TEXT NOT NULL DEFAULT '',
    version_name TEXT NOT NULL DEFAULT '',
    published_at TEXT NOT NULL DEFAULT '',
    usage_tips TEXT NOT NULL DEFAULT '[]',
    trigger_words TEXT NOT NULL DEFAULT '[]',
    description TEXT NOT NULL DEFAULT '',
    primary_tag TEXT,
    note TEXT NOT NULL DEFAULT '',
    rating INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    group_id TEXT,
    cover_image_id TEXT,
    source_key TEXT,
    text_hash TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    file_path TEXT
);
CREATE INDEX IF NOT EXISTS idx_loras_group ON loras(group_id);
CREATE INDEX IF NOT EXISTS idx_loras_source_key ON loras(source_key) WHERE source_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_loras_text_hash ON loras(text_hash) WHERE text_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS lora_images (
    id TEXT PRIMARY KEY,
    lora_id TEXT NOT NULL REFERENCES loras(id) ON DELETE CASCADE,
    file TEXT NOT NULL,
    thumb TEXT NOT NULL,
    original TEXT,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lora_images_lora ON lora_images(lora_id, sort);
CREATE TABLE IF NOT EXISTS lora_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '',
    icon TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_lora_groups_sort ON lora_groups(is_default DESC, sort, name);
CREATE TABLE IF NOT EXISTS lora_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS lora_card_tags (
    lora_id TEXT NOT NULL REFERENCES loras(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES lora_tags(id) ON DELETE CASCADE,
    PRIMARY KEY (lora_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_lora_card_tags_tag ON lora_card_tags(tag_id);
-- Civitai model downloads installed into the user's ComfyUI folder.
CREATE TABLE IF NOT EXISTS model_downloads (
    id TEXT PRIMARY KEY,
    model_id INTEGER NOT NULL,
    version_id INTEGER NOT NULL,
    file_id INTEGER NOT NULL,
    model_name TEXT NOT NULL DEFAULT '',
    version_name TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT '',
    file_name TEXT NOT NULL,
    target_subdir TEXT NOT NULL DEFAULT '',
    target_path TEXT NOT NULL,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    completed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_downloads_model ON model_downloads(model_id, version_id);
CREATE INDEX IF NOT EXISTS idx_model_downloads_completed ON model_downloads(completed_at);
-- Cache for scanning already-downloaded model folders (path -> hash + CivitAI lookup).
CREATE TABLE IF NOT EXISTS lora_file_scans (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    model_id INTEGER,
    version_id INTEGER,
    model_name TEXT,
    version_name TEXT,
    model_type TEXT,
    base_model TEXT,
    trained_words TEXT NOT NULL DEFAULT '[]',
    image_count INTEGER NOT NULL DEFAULT 0,
    preview_url TEXT,
    status TEXT NOT NULL,
    error TEXT,
    looked_up_at TEXT NOT NULL
);
"#;

pub fn open(dir: &Path) -> Result<Connection, String> {
    let conn = Connection::open(dir.join("library.db")).map_err(es)?;
    let _ = conn.pragma_update(None, "journal_mode", "WAL");
    let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    let _ = conn.execute_batch("PRAGMA foreign_keys=ON;");
    // Idempotent: CREATE IF NOT EXISTS + a cheap PRAGMA check. Keeps every
    // caller (and tests) safe without a separate init step.
    init_schema(&conn)?;
    Ok(conn)
}

pub fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(es)?;
    ensure_columns(conn)?;
    // after ensure_columns: the index needs the migrated column to exist
    dedup::backfill_once(conn);
    migrate_lora_rich_descriptions(conn);
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_cards_group ON cards(group_id);
         CREATE INDEX IF NOT EXISTS idx_cards_source_key ON cards(source_key) WHERE source_key IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_cards_text_hash ON cards(text_hash) WHERE text_hash IS NOT NULL;",
    )
    .map_err(es)?;
    default_group_id(conn).map(|_| ())
}

/// Adds columns introduced after v1 to existing libraries.
fn ensure_columns(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn.prepare("PRAGMA table_info(cards)").map_err(es)?;
    let names = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(es)?
        .filter_map(|n| n.ok())
        .collect::<Vec<String>>();
    drop(stmt);

    if !names.iter().any(|n| n == "negative_prompt") {
        conn.execute("ALTER TABLE cards ADD COLUMN negative_prompt TEXT NOT NULL DEFAULT ''", [])
            .map_err(es)?;
    }
    if !names.iter().any(|n| n == "loras") {
        conn.execute(
            "ALTER TABLE cards ADD COLUMN loras TEXT NOT NULL DEFAULT '[]'",
            [],
        )
        .map_err(es)?;
    }
    if !names.iter().any(|n| n == "variants_json") {
        conn.execute("ALTER TABLE cards ADD COLUMN variants_json TEXT NOT NULL DEFAULT '[]'", [])
            .map_err(es)?;
    }
    if !names.iter().any(|n| n == "group_id") {
        conn.execute("ALTER TABLE cards ADD COLUMN group_id TEXT", [])
            .map_err(es)?;
    }
    if !names.iter().any(|n| n == "author") {
        conn.execute("ALTER TABLE cards ADD COLUMN author TEXT", []).map_err(es)?;
    }
    if !names.iter().any(|n| n == "checkpoint") {
        conn.execute("ALTER TABLE cards ADD COLUMN checkpoint TEXT", []).map_err(es)?;
    }
    if !names.iter().any(|n| n == "base_model") {
        conn.execute("ALTER TABLE cards ADD COLUMN base_model TEXT NOT NULL DEFAULT ''", [])
            .map_err(es)?;
    }
    if !names.iter().any(|n| n == "meta_json") {
        conn.execute("ALTER TABLE cards ADD COLUMN meta_json TEXT NOT NULL DEFAULT '[]'", [])
            .map_err(es)?;
    }
    if !names.iter().any(|n| n == "workflow_summary") {
        conn.execute(
            "ALTER TABLE cards ADD COLUMN workflow_summary TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(es)?;
    }
    if !names.iter().any(|n| n == "source_key") {
        conn.execute("ALTER TABLE cards ADD COLUMN source_key TEXT", []).map_err(es)?;
    }
    if !names.iter().any(|n| n == "text_hash") {
        conn.execute("ALTER TABLE cards ADD COLUMN text_hash TEXT", []).map_err(es)?;
    }
    if !names.iter().any(|n| n == "pinned") {
        conn.execute("ALTER TABLE cards ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0", [])
            .map_err(es)?;
    }

    // The lora shelf mirrors the card schema; `pinned` and `file_path` were
    // added after v1.
    let mut stmt = conn.prepare("PRAGMA table_info(loras)").map_err(es)?;
    let lora_names = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(es)?
        .filter_map(|n| n.ok())
        .collect::<Vec<String>>();
    drop(stmt);
    if !lora_names.iter().any(|n| n == "pinned") {
        conn.execute("ALTER TABLE loras ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0", [])
            .map_err(es)?;
    }
    if !lora_names.iter().any(|n| n == "file_path") {
        conn.execute("ALTER TABLE loras ADD COLUMN file_path TEXT", [])
            .map_err(es)?;
    }
    if !lora_names.iter().any(|n| n == "version_name") {
        conn.execute("ALTER TABLE loras ADD COLUMN version_name TEXT NOT NULL DEFAULT ''", [])
            .map_err(es)?;
    }

    // Folder-scan cache gained a preview URL after its first schema.
    let mut stmt = conn.prepare("PRAGMA table_info(lora_file_scans)").map_err(es)?;
    let scan_names = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(es)?
        .filter_map(|n| n.ok())
        .collect::<Vec<String>>();
    drop(stmt);
    if !scan_names.is_empty() && !scan_names.iter().any(|n| n == "preview_url") {
        conn.execute("ALTER TABLE lora_file_scans ADD COLUMN preview_url TEXT", [])
            .map_err(es)?;
    }

    // Group appearance was added after v1 to both shelves. DEFAULT '' keeps
    // the seeded default group and all existing groups looking unchanged.
    ensure_group_columns(conn, "groups")?;
    ensure_group_columns(conn, "lora_groups")?;
    Ok(())
}

fn ensure_group_columns(conn: &Connection, table: &str) -> Result<(), String> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).map_err(es)?;
    let names = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(es)?
        .filter_map(|n| n.ok())
        .collect::<Vec<String>>();
    drop(stmt);

    for column in ["color", "icon"] {
        if !names.iter().any(|n| n == column) {
            conn.execute(
                &format!("ALTER TABLE {table} ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"),
                [],
            )
            .map_err(es)?;
        }
    }
    Ok(())
}

/// One-time migration: lora descriptions written before the rich renderer
/// came in as CivitAI HTML stripped down to plain text with newlines —
/// the renderer sees markup now, so those lines would collapse into one
/// space. Re-run them through the sanitizer (escapes stray HTML, wraps
/// plain lines into paragraphs). Soft-fails and retries on next open.
fn migrate_lora_rich_descriptions(conn: &Connection) {
    let flag: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'lora_desc_rich_v1'",
            [],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    if flag.is_some() {
        return;
    }

    let done = (|| -> Result<(), String> {
        let mut stmt = conn
            .prepare("SELECT id, description FROM loras WHERE description <> ''")
            .map_err(es)?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(es)?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);
        for (id, description) in rows {
            if description.contains('<') {
                continue; // already rich HTML
            }
            conn.execute(
                "UPDATE loras SET description = ?1 WHERE id = ?2",
                params![crate::civitai::sanitize_rich_html(&description), id],
            )
            .map_err(es)?;
        }
        conn.execute(
            "INSERT OR REPLACE INTO settings(key, value) VALUES('lora_desc_rich_v1', '1')",
            [],
        )
        .map_err(es)?;
        Ok(())
    })();
    let _ = done; // failing migration retries on the next open
}

/// Id of the default group; creates it (and backfills cards) when missing.
/// The seed name follows the stored UI language. Generic over the prompt
/// (`groups`/`cards`) and Lora (`lora_groups`/`loras`) shelves.
pub fn default_group_id_in(
    conn: &Connection,
    groups_table: &str,
    cards_table: &str,
) -> Result<String, String> {
    let sql = format!(
        "SELECT id FROM {groups_table} WHERE is_default = 1 LIMIT 1"
    );
    if let Some(id) = conn
        .query_row(&sql, [], |r| r.get::<_, String>(0))
        .optional()
        .map_err(es)?
    {
        return Ok(id);
    }

    let lang: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key = 'lang'", [], |r| r.get(0))
        .optional()
        .map_err(es)?;
    let name = if lang.as_deref() == Some("ru") { "Домашняя" } else { "Home" };
    let id = uuid::Uuid::new_v4().to_string();
    let ins = format!(
        "INSERT INTO {groups_table}(id, name, is_default, sort, created_at) VALUES(?1, ?2, 1, 0, ?3)"
    );
    conn.execute(&ins, rusqlite::params![id, name, chrono::Utc::now().to_rfc3339()])
        .map_err(es)?;
    let backfill = format!("UPDATE {cards_table} SET group_id = ?1 WHERE group_id IS NULL");
    conn.execute(&backfill, rusqlite::params![id]).map_err(es)?;
    Ok(id)
}

/// Prompt shelf default group (moved onto the generic helper).
pub fn default_group_id(conn: &Connection) -> Result<String, String> {
    default_group_id_in(conn, "groups", "cards")
}

/// Lora shelf default group.
pub fn default_lora_group_id(conn: &Connection) -> Result<String, String> {
    default_group_id_in(conn, "lora_groups", "loras")
}

pub fn read_settings(conn: &Connection) -> Result<AppSettings, String> {
    let mut s = app_settings_default();
    let mut stmt = conn.prepare("SELECT key, value FROM settings").map_err(es)?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(es)?;
    for row in rows {
        let (k, v) = row.map_err(es)?;
        match k.as_str() {
            "max_side" => {
                if let Ok(n) = v.parse::<u32>() {
                    s.max_side = n.clamp(320, 4096);
                }
            }
            "quality" => {
                if let Ok(n) = v.parse::<u8>() {
                    s.quality = n.clamp(30, 100);
                }
            }
            "format" => {
                if v == "jpeg" || v == "webp" {
                    s.format = v;
                }
            }
            "originals" => s.originals = v == "true",
            "thumbs" => s.thumbs = v != "false", // absent → default true
            "lang" => {
                if v == "en" || v == "ru" {
                    s.lang = v;
                }
            }
            "theme" => {
                if crate::models::is_valid_theme(&v) {
                    s.theme = v;
                }
            }
            "dark_variant" => {
                if crate::models::is_valid_dark_variant(&v) {
                    s.dark_variant = v;
                }
            }
            "card_style" => {
                if crate::models::is_valid_card_style(&v) {
                    s.card_style = v;
                }
            }
            "card_size" => {
                if let Ok(n) = v.parse::<u32>() {
                    s.card_size = normalize_stored_card_size(n);
                }
            }
            "smooth_scroll" => s.smooth_scroll = v == "true",
            "shelf_drafts" => s.shelf_drafts = v == "true",
            "civitai_api_key" => s.civitai_api_key_set = !v.trim().is_empty(),
            "lora_previews" => {
                if let Ok(n) = v.parse::<u32>() {
                    // 0 = all available; the UI keeps the floor at 1
                    s.lora_previews = n.clamp(0, 24);
                }
            }
            "update_auto_check" => s.update_auto_check = v != "false", // absent → default true
            "translate_lang" => {
                // An empty value means "not set up yet" and stays empty.
                if v.trim().is_empty() {
                    s.translate_lang = String::new();
                } else if let Ok(code) = crate::translate::normalize_target(&v) {
                    s.translate_lang = code;
                }
            }
            "comfyui_models_dir" => s.comfyui_models_dir = v.trim().to_string(),
            "download_subfolders" => {
                if let Ok(map) = serde_json::from_str(&v) {
                    s.download_subfolders = crate::downloads::sanitize_subfolder_map(map);
                }
            }
            "auto_add_lora" => s.auto_add_lora = v != "false", // absent → default true
            _ => {}
        }
    }
    Ok(s)
}

/// Reads one row from the settings table. Used for backend-only values such as
/// the CivitAI key and the daily-claim marker.
pub fn read_setting(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        rusqlite::params![key],
        |r| r.get(0),
    )
    .optional()
    .map_err(es)
}

/// Reads the CivitAI API key for backend HTTP clients. The key itself is never
/// part of [`AppSettings`], so it cannot leak into the webview.
pub fn read_civitai_key(conn: &Connection) -> Result<String, String> {
    Ok(read_setting(conn, "civitai_api_key")?
        .unwrap_or_default()
        .trim()
        .to_string())
}

pub(crate) fn put_setting(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES(?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        rusqlite::params![key, value],
    )
    .map_err(es)?;
    Ok(())
}

/// Settings that belong to this installation and must not travel in a library
/// archive: secrets and absolute machine-local paths.
pub const PRIVATE_SETTINGS: &[&str] = &["civitai_api_key", "comfyui_models_dir"];

/// Removes installation-private settings from a database snapshot.
pub fn strip_private_settings(conn: &Connection) -> Result<(), String> {
    for key in PRIVATE_SETTINGS {
        conn.execute("DELETE FROM settings WHERE key = ?1", [key])
            .map_err(es)?;
    }
    Ok(())
}

/// Reads the current installation's private settings so an import can keep
/// them instead of adopting the archive author's values.
pub fn capture_private_settings(
    conn: &Connection,
) -> Result<Vec<(&'static str, Option<String>)>, String> {
    let mut saved = Vec::with_capacity(PRIVATE_SETTINGS.len());
    for key in PRIVATE_SETTINGS {
        saved.push((*key, read_setting(conn, key)?));
    }
    Ok(saved)
}

/// Restores private settings after an import. Missing local values clear any
/// value that came from an older archive.
pub fn restore_private_settings(
    conn: &Connection,
    saved: &[(&'static str, Option<String>)],
) -> Result<(), String> {
    for (key, value) in saved {
        match value {
            Some(v) => put_setting(conn, key, v)?,
            None => {
                conn.execute("DELETE FROM settings WHERE key = ?1", [key])
                    .map_err(es)?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn get_settings(state: tauri::State<'_, crate::AppState>) -> Result<AppSettings, String> {
    let conn = open(&state.dir)?;
    read_settings(&conn)
}

#[tauri::command]
pub fn set_settings(
    state: tauri::State<'_, crate::AppState>,
    patch: SettingsPatch,
) -> Result<AppSettings, String> {
    let conn = open(&state.dir)?;
    apply_settings_patch(&conn, patch)
}

fn apply_settings_patch(conn: &Connection, patch: SettingsPatch) -> Result<AppSettings, String> {
    if let Some(v) = patch.max_side {
        put_setting(&conn, "max_side", &v.clamp(320, 4096).to_string())?;
    }
    if let Some(v) = patch.quality {
        put_setting(&conn, "quality", &v.clamp(30, 100).to_string())?;
    }
    if let Some(v) = patch.format {
        if v == "jpeg" || v == "webp" {
            put_setting(&conn, "format", &v)?;
        }
    }
    if let Some(v) = patch.originals {
        put_setting(&conn, "originals", if v { "true" } else { "false" })?;
    }
    if let Some(v) = patch.thumbs {
        put_setting(&conn, "thumbs", if v { "true" } else { "false" })?;
    }
    if let Some(v) = patch.lang {
        if v == "en" || v == "ru" {
            put_setting(&conn, "lang", &v)?;
        }
    }
    if let Some(v) = patch.theme {
        if crate::models::is_valid_theme(&v) {
            put_setting(&conn, "theme", &v)?;
        }
    }
    if let Some(v) = patch.dark_variant {
        if crate::models::is_valid_dark_variant(&v) {
            put_setting(&conn, "dark_variant", &v)?;
        }
    }
    if let Some(v) = patch.card_style {
        if crate::models::is_valid_card_style(&v) {
            put_setting(&conn, "card_style", &v)?;
        }
    }
    if let Some(v) = patch.card_size {
        put_setting(conn, "card_size", &clamp_card_size(v).to_string())?;
    }
    if let Some(v) = patch.smooth_scroll {
        put_setting(&conn, "smooth_scroll", if v { "true" } else { "false" })?;
    }
    if let Some(v) = patch.shelf_drafts {
        put_setting(&conn, "shelf_drafts", if v { "true" } else { "false" })?;
    }
    if let Some(v) = patch.civitai_api_key {
        put_setting(&conn, "civitai_api_key", v.trim())?;
    }
    if let Some(v) = patch.lora_previews {
        put_setting(&conn, "lora_previews", &v.clamp(0, 24).to_string())?;
    }
    if let Some(v) = patch.update_auto_check {
        put_setting(&conn, "update_auto_check", if v { "true" } else { "false" })?;
    }
    if let Some(v) = patch.translate_lang {
        // An empty string clears the choice (the card then offers setup).
        if v.trim().is_empty() {
            put_setting(&conn, "translate_lang", "")?;
        } else if let Ok(code) = crate::translate::normalize_target(&v) {
            put_setting(&conn, "translate_lang", &code)?;
        }
    }
    if let Some(v) = patch.comfyui_models_dir {
        put_setting(&conn, "comfyui_models_dir", v.trim())?;
    }
    if let Some(v) = patch.download_subfolders {
        let clean = crate::downloads::sanitize_subfolder_map(v);
        let json = serde_json::to_string(&clean).map_err(es)?;
        put_setting(&conn, "download_subfolders", &json)?;
    }
    if let Some(v) = patch.auto_add_lora {
        put_setting(&conn, "auto_add_lora", if v { "true" } else { "false" })?;
    }
    read_settings(conn)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{CARD_SIZE_DEFAULT, CARD_SIZE_MAX, CARD_SIZE_MIN};

    #[test]
    fn card_size_defaults_to_auto_and_clamps_scale() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-card-size-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir).unwrap();
        assert_eq!(read_settings(&conn).unwrap().card_size, CARD_SIZE_DEFAULT);

        let mut patch = SettingsPatch::default();
        patch.card_size = Some(60);
        assert_eq!(apply_settings_patch(&conn, patch).unwrap().card_size, 60);

        let mut auto = SettingsPatch::default();
        auto.card_size = Some(0);
        assert_eq!(apply_settings_patch(&conn, auto).unwrap().card_size, 0);

        let mut low = SettingsPatch::default();
        low.card_size = Some(1);
        assert_eq!(apply_settings_patch(&conn, low).unwrap().card_size, CARD_SIZE_MIN);

        let mut high = SettingsPatch::default();
        high.card_size = Some(900);
        assert_eq!(apply_settings_patch(&conn, high).unwrap().card_size, CARD_SIZE_MAX);

        // Legacy pixel widths from the first slider are read back as auto.
        put_setting(&conn, "card_size", "236").unwrap();
        assert_eq!(read_settings(&conn).unwrap().card_size, CARD_SIZE_DEFAULT);
        put_setting(&conn, "card_size", "360").unwrap();
        assert_eq!(read_settings(&conn).unwrap().card_size, CARD_SIZE_DEFAULT);
        put_setting(&conn, "card_size", "57").unwrap();
        assert_eq!(read_settings(&conn).unwrap().card_size, 57);

        put_setting(&conn, "card_size", "not-a-number").unwrap();
        assert_eq!(read_settings(&conn).unwrap().card_size, CARD_SIZE_DEFAULT);
        drop(conn);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn migrates_scan_cache_without_preview_url() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-scan-migrate-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        {
            let conn = Connection::open(dir.join("library.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE lora_file_scans (
                    path TEXT PRIMARY KEY,
                    size INTEGER NOT NULL,
                    mtime INTEGER NOT NULL,
                    sha256 TEXT NOT NULL,
                    model_id INTEGER,
                    version_id INTEGER,
                    model_name TEXT,
                    version_name TEXT,
                    model_type TEXT,
                    base_model TEXT,
                    trained_words TEXT NOT NULL DEFAULT '[]',
                    image_count INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL,
                    error TEXT,
                    looked_up_at TEXT NOT NULL
                );",
            )
            .unwrap();
        }
        let conn = open(&dir).unwrap();
        let has_preview: bool = conn
            .prepare("PRAGMA table_info(lora_file_scans)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .filter_map(|n| n.ok())
            .any(|n| n == "preview_url");
        assert!(has_preview);
        // Existing rows survive the migration with a NULL preview URL.
        conn.execute(
            "INSERT INTO lora_file_scans (path, size, mtime, sha256, status, looked_up_at)
             VALUES ('/x/a.safetensors', 1, 2, 'abc', 'matched', 'now')",
            [],
        )
        .unwrap();
        drop(conn);
        std::fs::remove_dir_all(dir).ok();
    }
}
