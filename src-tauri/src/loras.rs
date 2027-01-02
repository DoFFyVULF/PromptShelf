//! LoraShelf backend: a parallel shelf to the prompt cards, with its own
//! groups and tags tables. Schema mirrors `cards.rs` so both shelves evolve
//! the same way; the SQL differs only in table/column names.

use crate::cards::{clean_tags, image_info_from_row};
use crate::dedup;
use crate::images::{self, ImportSettings};
use crate::models::{
    es, DuplicateCheckInput, DuplicateHit, GroupInfo, GroupStyleInput, ImageInfo, ListFilter, LoraDetail,
    LoraShelfIndexEntry, LoraSummary, MoveCardsInput, NewGroupInput, NewLoraInput, ReorderGroupsInput,
    RenameGroupInput, TagCount, UpdateLoraInput,
};
use crate::store;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::path::Path;

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// Trims each entry, drops empties/oversized ones, de-duplicates case-insensitive.
fn clean_strings(values: &[String], max_each: usize, max_total: usize) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for v in values {
        if out.len() >= max_total {
            break;
        }
        let v = v.trim().to_string();
        if v.is_empty() || v.len() > max_each {
            continue;
        }
        if seen.insert(v.to_lowercase()) {
            out.push(v);
        }
    }
    out
}

fn strings_json(values: &[String]) -> String {
    serde_json::to_string(&clean_strings(values, 96, 64)).unwrap_or_else(|_| "[]".to_string())
}

fn parse_strings(s: &str) -> Vec<String> {
    serde_json::from_str(s).unwrap_or_default()
}

fn tag_id(conn: &Connection, name: &str) -> Result<i64, String> {
    conn.execute(
        "INSERT INTO lora_tags(name) VALUES(?1) ON CONFLICT(name) DO NOTHING",
        params![name],
    )
    .map_err(es)?;
    conn.query_row("SELECT id FROM lora_tags WHERE name = ?1", params![name], |r| {
        r.get::<_, i64>(0)
    })
    .map_err(es)
}

fn link_tags(conn: &Connection, lora_id: &str, tags: &[String]) -> Result<(), String> {
    for t in tags {
        let id = tag_id(conn, t)?;
        conn.execute(
            "INSERT OR IGNORE INTO lora_card_tags(lora_id, tag_id) VALUES(?1, ?2)",
            params![lora_id, id],
        )
        .map_err(es)?;
    }
    Ok(())
}

fn drop_orphan_tags(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "DELETE FROM lora_tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM lora_card_tags)",
        [],
    )
    .map_err(es)?;
    Ok(())
}

fn abs(dir: &Path, rel_path: &str) -> String {
    dir.join(rel_path).to_string_lossy().into_owned()
}

/// True when the lora has a model file on disk: a user-linked path that still
/// exists, or an installed CivitAI download matching its origin key.
fn lora_is_downloaded(
    installed: &[crate::downloads::InstalledFile],
    source_key: &str,
    file_path: &str,
) -> bool {
    let manual = file_path.trim();
    (!manual.is_empty() && Path::new(manual).is_file())
        || crate::downloads::installed_path_for(installed, source_key).is_some()
}

/// Resolves the model file behind a shelf lora: a user-linked path wins while
/// the file exists, otherwise fall back to the CivitAI download record for its
/// origin key. Manual loras without a linked file resolve to `None`.
fn lora_model_file(dir: &Path, source_key: &str, file_path: &str) -> Option<String> {
    let manual = file_path.trim();
    if !manual.is_empty() && Path::new(manual).is_file() {
        return Some(manual.to_string());
    }
    crate::downloads::downloaded_path_for_key(dir, source_key)
}

/// `civitai:model:<id>` / `civitai:model:<id>:<version>` → the CivitAI page
/// link behind the source key (pinned to the version when one is known).
/// Manual loras (no import origin) stay empty — the detail card then hides the
/// link.
fn lora_source_url(source_key: &str) -> String {
    let Some(raw) = source_key.strip_prefix("civitai:model:") else {
        return String::new();
    };
    let (model_id, version_id) = match raw.split_once(':') {
        Some((model, version)) => (model, Some(version)),
        None => (raw, None),
    };
    if model_id.is_empty() || !model_id.chars().all(|c| c.is_ascii_digit()) {
        return String::new();
    }
    match version_id {
        Some(v) => v
            .parse::<i64>()
            .ok()
            .map(|v| format!("https://civitai.com/models/{model_id}?modelVersionId={v}"))
            .unwrap_or_default(),
        None => format!("https://civitai.com/models/{model_id}"),
    }
}

fn tags_for_loras(conn: &Connection, ids: &[String]) -> Result<HashMap<String, Vec<String>>, String> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    let idset: HashSet<&String> = ids.iter().collect();
    let mut stmt = conn
        .prepare(
            "SELECT ct.lora_id, t.name FROM lora_card_tags ct
             JOIN lora_tags t ON t.id = ct.tag_id ORDER BY t.name",
        )
        .map_err(es)?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(es)?;
    for row in rows {
        let (lora_id, name) = row.map_err(es)?;
        if idset.contains(&lora_id) {
            map.entry(lora_id).or_default().push(name);
        }
    }
    Ok(map)
}

// ---------------------------------------------------------------- list

fn build_filter_sql(filter: &ListFilter) -> (String, Vec<rusqlite::types::Value>) {
    use rusqlite::types::Value;
    let mut clauses: Vec<String> = Vec::new();
    let mut vals: Vec<Value> = Vec::new();
    let searching = filter
        .q
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());

    if let Some(q) = filter.q.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let escaped = q
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let pat = format!("%{}%", escaped.to_lowercase());
        clauses.push(
            "(LOWER(c.name) LIKE ? ESCAPE '\\' OR LOWER(c.description) LIKE ? ESCAPE '\\'
              OR LOWER(c.base_model) LIKE ? ESCAPE '\\' OR LOWER(c.trigger_words) LIKE ? ESCAPE '\\'
              OR EXISTS (
                SELECT 1 FROM lora_card_tags ct2 JOIN lora_tags t2 ON t2.id = ct2.tag_id
                WHERE ct2.lora_id = c.id AND LOWER(t2.name) LIKE ? ESCAPE '\\'
              ))"
            .to_string(),
        );
        for _ in 0..5 {
            vals.push(Value::Text(pat.clone()));
        }
    }

    let tags = clean_tags(&filter.tags);
    if !tags.is_empty() {
        let placeholders = vec!["?"; tags.len()].join(",");
        let match_all = if filter.match_all_tags {
            " GROUP BY ct.lora_id HAVING COUNT(DISTINCT t.id) = ?"
        } else {
            ""
        };
        clauses.push(format!(
            "c.id IN (SELECT ct.lora_id FROM lora_card_tags ct JOIN lora_tags t ON t.id = ct.tag_id WHERE t.name COLLATE NOCASE IN ({placeholders}){match_all})"
        ));
        let tag_count = tags.len() as i64;
        for t in tags {
            vals.push(Value::Text(t));
        }
        if filter.match_all_tags {
            vals.push(Value::Integer(tag_count));
        }
    }

    let min_rating = filter.min_rating.clamp(0, 5);
    if min_rating > 0 {
        clauses.push("c.rating >= ?".to_string());
        vals.push(Value::Integer(min_rating));
    }

    // A text query is a shelf-wide lookup: matches surface from every group,
    // each carrying its group mark in the UI. The active group still scopes
    // normal browsing and tag filters when there is no query.
    if !searching {
        if let Some(g) = filter.group_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            clauses.push("c.group_id = ?".to_string());
            vals.push(Value::Text(g.to_string()));
        }
    }

    let models: Vec<String> = filter
        .models
        .iter()
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect();
    if !models.is_empty() {
        let placeholders = vec!["?"; models.len()].join(",");
        clauses.push(format!(
            "TRIM(c.base_model) COLLATE NOCASE IN ({placeholders})"
        ));
        for m in models {
            vals.push(Value::Text(m));
        }
    }

    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };

    let order_sql = match filter.sort.as_deref() {
        Some("oldest") => "c.created_at ASC".to_string(),
        Some("rating") => "c.rating DESC, c.created_at DESC".to_string(),
        _ => "c.created_at DESC".to_string(),
    };

    // Pinned loras are always first, whatever the chosen order is.
    (format!("{where_sql} ORDER BY c.pinned DESC, {order_sql}"), vals)
}

pub fn list_loras_inner(dir: &Path, filter: &ListFilter) -> Result<Vec<LoraSummary>, String> {
    let conn = store::open(dir)?;
    store::default_lora_group_id(&conn)?;

    let (tail, vals) = build_filter_sql(filter);
    // Columns: 0..=9 lora fields, 10..=16 cover image, 17 group, 18 origin,
    // 19 pinned, 20 manual file path.
    let sql = format!(
        "SELECT c.id, c.name, c.base_model, c.published_at, c.primary_tag, c.trigger_words, c.rating, c.created_at, c.updated_at, c.cover_image_id,
                cv.id, cv.file, cv.thumb, cv.original, cv.width, cv.height, cv.bytes,
                c.group_id, c.source_key, c.pinned, c.file_path
         FROM loras c
         LEFT JOIN lora_images cv ON cv.lora_id = c.id
           AND cv.id = COALESCE(c.cover_image_id,
                 (SELECT x.id FROM lora_images x WHERE x.lora_id = c.id ORDER BY x.sort, x.id LIMIT 1))
         {tail}"
    );

    let installed = crate::downloads::list_installed(dir);
    let mut stmt = conn.prepare(&sql).map_err(es)?;
    let mapped = stmt
        .query_map(rusqlite::params_from_iter(vals.iter()), |r| {
            let cover_id: Option<String> = r.get(9)?;
            let file: Option<String> = r.get(11)?;
            let cover = if cover_id.is_some() && file.is_some() {
                Some(ImageInfo {
                    id: r.get(10)?,
                    file: abs(dir, &file.unwrap()),
                    thumb: abs(dir, &r.get::<_, String>(12)?),
                    original: r.get::<_, Option<String>>(13)?.map(|p| abs(dir, &p)),
                    width: r.get(14)?,
                    height: r.get(15)?,
                    bytes: r.get(16)?,
                })
            } else {
                None
            };
            let trigger_raw: String = r.get(5)?;
            let source_key = r.get::<_, Option<String>>(18)?.unwrap_or_default();
            let file_path = r.get::<_, Option<String>>(20)?.unwrap_or_default();
            let downloaded = lora_is_downloaded(&installed, &source_key, &file_path);
            Ok(LoraSummary {
                id: r.get(0)?,
                name: r.get(1)?,
                base_model: r.get(2)?,
                published_at: r.get(3)?,
                primary_tag: r.get(4)?,
                trigger_words: parse_strings(&trigger_raw),
                rating: r.get(6)?,
                created_at: r.get(7)?,
                updated_at: r.get(8)?,
                source_url: lora_source_url(&source_key),
                tags: Vec::new(),
                cover,
                group_id: r.get::<_, Option<String>>(17)?.unwrap_or_default(),
                pinned: r.get::<_, i64>(19)? != 0,
                downloaded,
            })
        })
        .map_err(es)?;

    let mut out: Vec<LoraSummary> = Vec::new();
    let mut ids: Vec<String> = Vec::new();
    for row in mapped {
        let entry = row.map_err(es)?;
        ids.push(entry.id.clone());
        out.push(entry);
    }
    drop(stmt);
    let tag_map = tags_for_loras(&conn, &ids)?;
    for (i, id) in ids.iter().enumerate() {
        out[i].tags = tag_map.get(id).cloned().unwrap_or_default();
    }
    // legacy NULL groups fall back to the lora default group
    let mut fallback: Option<String> = None;
    for s in &mut out {
        if s.group_id.is_empty() {
            if fallback.is_none() {
                fallback = Some(store::default_lora_group_id(&conn)?);
            }
            s.group_id = fallback.clone().unwrap_or_default();
        }
    }
    Ok(out)
}

/// Compact shelf index: one tiny row per lora (name, CivitAI origin, whether
/// its model file is on disk). Used by the prompt card's LoRA list/tree and
/// the CivitAI model card to mark what already lives in LoraShelf; no covers,
/// tags, filters, ordering or paging, and `list_installed` runs once.
pub fn lora_shelf_index_inner(dir: &Path) -> Result<Vec<LoraShelfIndexEntry>, String> {
    let conn = store::open(dir)?;
    let installed = crate::downloads::list_installed(dir);
    let mut stmt = conn
        .prepare("SELECT name, source_key, file_path FROM loras")
        .map_err(es)?;
    let rows = stmt
        .query_map([], |r| {
            let name: String = r.get(0)?;
            let source_key: String = r.get::<_, Option<String>>(1)?.unwrap_or_default();
            let file_path: String = r.get::<_, Option<String>>(2)?.unwrap_or_default();
            Ok(LoraShelfIndexEntry {
                name,
                downloaded: lora_is_downloaded(&installed, &source_key, &file_path),
                source_key,
            })
        })
        .map_err(es)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(es)?);
    }
    Ok(out)
}

// ---------------------------------------------------------------- detail

pub fn get_lora_inner(dir: &Path, id: &str) -> Result<LoraDetail, String> {
    let conn = store::open(dir)?;

    let mut source_key = String::new();
    let mut manual_path = String::new();
    let mut lora = conn
        .query_row(
            "SELECT id, name, base_model, published_at, usage_tips, trigger_words, description,
                    primary_tag, note, rating, created_at, updated_at, group_id, source_key, file_path,
                    version_name, pinned
             FROM loras WHERE id = ?1",
            params![id],
            |r| {
                let usage_raw: String = r.get(4)?;
                let trigger_raw: String = r.get(5)?;
                source_key = r.get::<_, Option<String>>(13)?.unwrap_or_default();
                manual_path = r.get::<_, Option<String>>(14)?.unwrap_or_default();
                Ok(LoraDetail {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    base_model: r.get(2)?,
                    version_name: r.get::<_, Option<String>>(15)?.unwrap_or_default(),
                    published_at: r.get(3)?,
                    usage_tips: parse_strings(&usage_raw),
                    trigger_words: parse_strings(&trigger_raw),
                    description: r.get(6)?,
                    primary_tag: r.get(7)?,
                    note: r.get(8)?,
                    rating: r.get(9)?,
                    pinned: r.get::<_, i64>(16)? != 0,
                    created_at: r.get(10)?,
                    updated_at: r.get(11)?,
                    source_url: lora_source_url(&source_key),
                    group_id: r.get::<_, Option<String>>(12)?.unwrap_or_default(),
                    tags: Vec::new(),
                    images: Vec::new(),
                    cover: None,
                    downloaded: false,
                    downloaded_path: None,
                    file_path: String::new(),
                })
            },
        )
        .map_err(|e| format!("lora not found: {e}"))?;
    lora.file_path = manual_path;
    let downloaded_path = lora_model_file(dir, &source_key, &lora.file_path);
    lora.downloaded = downloaded_path.is_some();
    lora.downloaded_path = downloaded_path;
    if lora.group_id.is_empty() {
        lora.group_id = store::default_lora_group_id(&conn)?;
    }

    {
        let mut stmt = conn
            .prepare(
                "SELECT id, file, thumb, original, width, height, bytes
                 FROM lora_images WHERE lora_id = ?1 ORDER BY sort, id",
            )
            .map_err(es)?;
        let rows = stmt.query_map(params![id], |r| image_info_from_row(dir, r)).map_err(es)?;
        for row in rows {
            lora.images.push(row.map_err(es)?);
        }
    }

    {
        let mut stmt = conn
            .prepare(
                "SELECT t.name FROM lora_card_tags ct JOIN lora_tags t ON t.id = ct.tag_id
                 WHERE ct.lora_id = ?1 ORDER BY t.name",
            )
            .map_err(es)?;
        let rows = stmt.query_map(params![id], |r| r.get::<_, String>(0)).map_err(es)?;
        for row in rows {
            lora.tags.push(row.map_err(es)?);
        }
    }

    lora.cover = lora.images.first().cloned();
    Ok(lora)
}

// ---------------------------------------------------------------- create

pub fn create_lora_inner(dir: &Path, input: NewLoraInput) -> Result<LoraDetail, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("LORA_NAME_REQUIRED".to_string());
    }
    let conn = store::open(dir)?;
    let settings: ImportSettings = images::import_settings(&conn);

    // Compress staged preview images first; roll back created files on failure.
    let mut processed: Vec<images::Processed> = Vec::new();
    for p in &input.images {
        match images::process_into(Path::new(p), dir, &settings) {
            Ok(pr) => processed.push(pr),
            Err(e) => {
                for pr in &processed {
                    let _ = std::fs::remove_file(dir.join(&pr.file));
                    let _ = std::fs::remove_file(dir.join(&pr.thumb));
                    if let Some(o) = &pr.original {
                        let _ = std::fs::remove_file(dir.join(o));
                    }
                }
                return Err(e);
            }
        }
    }

    let id = uuid::Uuid::new_v4().to_string();
    let ts = now();
    let rating = input.rating.clamp(0, 5);
    let tags = clean_tags(&input.tags);
    let base_model = input.base_model.trim().to_string();
    let version_name = input.version_name.trim().to_string();
    let published_at = input.published_at.trim().to_string();
    let usage_tips = strings_json(&input.usage_tips);
    let trigger_words = strings_json(&input.trigger_words);
    let description = crate::civitai::sanitize_rich_html(&input.description.trim());
    let primary_tag = input
        .primary_tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 48)
        .map(|s| s.to_string());
    let note = input.note.trim().to_string();
    let source_key = input
        .source_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let text_hash = dedup::text_fingerprint(&name);
    let file_path = input.file_path.trim().to_string();
    let file_path = if file_path.is_empty() { None } else { Some(file_path) };

    let group_id = match input.group_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(g) => {
            let ok: bool = conn
                .query_row("SELECT 1 FROM lora_groups WHERE id = ?1", params![g], |_| Ok(true))
                .optional()
                .map_err(es)?
                .unwrap_or(false);
            if ok { g.to_string() } else { store::default_lora_group_id(&conn)? }
        }
        None => store::default_lora_group_id(&conn)?,
    };

    conn.execute(
        "INSERT INTO loras(id, name, base_model, published_at, usage_tips, trigger_words, description,
                           primary_tag, note, rating, created_at, updated_at, group_id, source_key, text_hash,
                           version_name, file_path)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11,?12,?13,?14,?15,?16)",
        params![
            id, name, base_model, published_at, usage_tips, trigger_words, description,
            primary_tag, note, rating, ts, group_id, source_key, text_hash, version_name, file_path
        ],
    )
    .map_err(es)?;

    for (i, pr) in processed.iter().enumerate() {
        let img_id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO lora_images(id, lora_id, file, thumb, original, width, height, bytes, sort)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![img_id, id, pr.file, pr.thumb, pr.original, pr.width, pr.height, pr.bytes, i as i64],
        )
        .map_err(es)?;
        if i == 0 {
            conn.execute("UPDATE loras SET cover_image_id = ?1 WHERE id = ?2", params![img_id, id])
                .map_err(es)?;
        }
    }

    link_tags(&conn, &id, &tags)?;
    drop_orphan_tags(&conn)?;

    for p in &input.images {
        let _ = std::fs::remove_file(p);
    }

    get_lora_inner(dir, &id)
}

// ---------------------------------------------------------------- update / delete

pub fn update_lora_inner(dir: &Path, input: UpdateLoraInput) -> Result<LoraDetail, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("LORA_NAME_REQUIRED".to_string());
    }
    let conn = store::open(dir)?;
    let rating = input.rating.clamp(0, 5);
    let tags = clean_tags(&input.tags);
    let base_model = input.base_model.trim().to_string();
    let usage_tips = strings_json(&input.usage_tips);
    let trigger_words = strings_json(&input.trigger_words);
    let description = crate::civitai::sanitize_rich_html(&input.description.trim());
    let primary_tag = input
        .primary_tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 48)
        .map(|s| s.to_string());
    let note = input.note.trim().to_string();
    let file_path = input.file_path.trim().to_string();
    if file_path.len() > 4096 {
        return Err("LORA_FILE_PATH_TOO_LONG".to_string());
    }
    // Validate only a newly entered path: an already-linked file that moved
    // away must not block saving unrelated edits, and the edit form shows it.
    let previous_path: Option<String> = conn
        .query_row("SELECT file_path FROM loras WHERE id = ?1", params![input.id], |r| r.get(0))
        .optional()
        .map_err(es)?
        .flatten();
    let unchanged = previous_path.as_deref().map(str::trim).unwrap_or_default() == file_path;
    if !file_path.is_empty() && !unchanged && !Path::new(&file_path).is_file() {
        return Err("LORA_FILE_NOT_FOUND".to_string());
    }

    let n = conn
        .execute(
            "UPDATE loras SET name = ?1, base_model = ?2, usage_tips = ?3, trigger_words = ?4,
                              description = ?5, primary_tag = ?6, note = ?7, rating = ?8,
                              text_hash = ?9, updated_at = ?10, file_path = ?11
             WHERE id = ?12",
            params![name, base_model, usage_tips, trigger_words, description, primary_tag, note, rating, dedup::text_fingerprint(&name), now(), file_path, input.id],
        )
        .map_err(es)?;
    if n == 0 {
        return Err("lora not found".to_string());
    }

    conn.execute("DELETE FROM lora_card_tags WHERE lora_id = ?1", params![input.id]).map_err(es)?;
    link_tags(&conn, &input.id, &tags)?;
    drop_orphan_tags(&conn)?;

    get_lora_inner(dir, &input.id)
}

pub fn delete_lora_inner(dir: &Path, id: &str) -> Result<(), String> {
    let conn = store::open(dir)?;

    let mut files: Vec<String> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT file, thumb, original FROM lora_images WHERE lora_id = ?1")
            .map_err(es)?;
        let rows = stmt
            .query_map(params![id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(es)?;
        for row in rows {
            let (f, t, o) = row.map_err(es)?;
            files.push(f);
            files.push(t);
            if let Some(o) = o {
                files.push(o);
            }
        }
    }

    conn.execute("DELETE FROM loras WHERE id = ?1", params![id]).map_err(es)?;
    drop_orphan_tags(&conn)?;

    for f in files {
        let _ = std::fs::remove_file(dir.join(f));
    }
    Ok(())
}

// ---------------------------------------------------------------- images

pub fn add_lora_image_inner(dir: &Path, lora: &str, path: &str) -> Result<ImageInfo, String> {
    let conn = store::open(dir)?;
    let settings = images::import_settings(&conn);
    let pr = images::process_into(Path::new(path), dir, &settings)?;
    let _ = std::fs::remove_file(path);

    let next: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sort) + 1, 0) FROM lora_images WHERE lora_id = ?1",
            params![lora],
            |r| r.get(0),
        )
        .map_err(es)?;
    let img_id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO lora_images(id, lora_id, file, thumb, original, width, height, bytes, sort)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![img_id, lora, pr.file, pr.thumb, pr.original, pr.width, pr.height, pr.bytes, next],
    )
    .map_err(es)?;

    conn.execute(
        "UPDATE loras SET cover_image_id = ?1 WHERE id = ?2 AND cover_image_id IS NULL",
        params![img_id, lora],
    )
    .map_err(es)?;

    Ok(ImageInfo {
        id: img_id,
        file: abs(dir, &pr.file),
        thumb: abs(dir, &pr.thumb),
        original: pr.original.map(|p| abs(dir, &p)),
        width: pr.width,
        height: pr.height,
        bytes: pr.bytes,
    })
}

pub fn delete_lora_image_inner(dir: &Path, id: &str) -> Result<(), String> {
    let conn = store::open(dir)?;
    let row = conn
        .query_row(
            "SELECT file, thumb, original FROM lora_images WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .map_err(|e| format!("image not found: {e}"))?;

    conn.execute("DELETE FROM lora_images WHERE id = ?1", params![id]).map_err(es)?;
    conn.execute("UPDATE loras SET cover_image_id = NULL WHERE cover_image_id = ?1", params![id])
        .map_err(es)?;

    let _ = std::fs::remove_file(dir.join(&row.0));
    let _ = std::fs::remove_file(dir.join(&row.1));
    if let Some(o) = row.2 {
        let _ = std::fs::remove_file(dir.join(o));
    }
    Ok(())
}

pub fn set_lora_cover_inner(dir: &Path, id: &str) -> Result<(), String> {
    let conn = store::open(dir)?;
    let lora: String = conn
        .query_row("SELECT lora_id FROM lora_images WHERE id = ?1", params![id], |r| r.get(0))
        .map_err(es)?;
    conn.execute("UPDATE loras SET cover_image_id = ?1 WHERE id = ?2", params![id, lora])
        .map_err(es)?;
    Ok(())
}

/// Pins/unpins a lora. Like the prompt shelf, this only changes shelf position.
pub fn set_lora_pinned_inner(dir: &Path, id: &str, pinned: bool) -> Result<(), String> {
    let conn = store::open(dir)?;
    let n = conn
        .execute(
            "UPDATE loras SET pinned = ?1 WHERE id = ?2",
            params![if pinned { 1 } else { 0 }, id],
        )
        .map_err(es)?;
    if n == 0 {
        return Err("lora not found".to_string());
    }
    Ok(())
}

// ---------------------------------------------------------------- groups

pub fn list_lora_groups_inner(dir: &Path) -> Result<Vec<GroupInfo>, String> {
    let conn = store::open(dir)?;
    store::default_lora_group_id(&conn)?;

    let mut stmt = conn
        .prepare(
            "SELECT g.id, g.name, g.is_default, COUNT(c.id), g.color, g.icon
             FROM lora_groups g
             LEFT JOIN loras c ON c.group_id = g.id
             GROUP BY g.id
             ORDER BY g.is_default DESC, g.sort, g.name COLLATE NOCASE",
        )
        .map_err(es)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(GroupInfo {
                id: r.get(0)?,
                name: r.get(1)?,
                is_default: r.get::<_, i64>(2)? != 0,
                count: r.get(3)?,
                color: r.get(4)?,
                icon: r.get(5)?,
            })
        })
        .map_err(es)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(es)?);
    }
    Ok(out)
}

fn clean_group_name(name: &str) -> Result<String, String> {
    let name = name.trim().replace('\n', " ");
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return Err("GROUP_NAME_REQUIRED".to_string());
    }
    if name.len() > 48 {
        return Err("GROUP_NAME_TOO_LONG".to_string());
    }
    Ok(name)
}

pub fn create_lora_group_inner(dir: &Path, input: NewGroupInput) -> Result<GroupInfo, String> {
    let name = clean_group_name(&input.name)?;
    let color = crate::group_style::clean_color(&input.color)?;
    let icon = crate::group_style::clean_icon(&input.icon)?;
    let conn = store::open(dir)?;
    let sort: i64 = conn
        .query_row("SELECT COALESCE(MAX(sort) + 1, 1) FROM lora_groups", [], |r| r.get(0))
        .map_err(es)?;
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO lora_groups(id, name, is_default, sort, created_at, color, icon)
         VALUES(?1, ?2, 0, ?3, ?4, ?5, ?6)",
        params![id, name, sort, now(), color, icon],
    )
    .map_err(es)?;
    Ok(GroupInfo { id, name, is_default: false, count: 0, color, icon })
}

pub fn set_lora_group_style_inner(dir: &Path, input: GroupStyleInput) -> Result<(), String> {
    let color = crate::group_style::clean_color(&input.color)?;
    let icon = crate::group_style::clean_icon(&input.icon)?;
    let conn = store::open(dir)?;
    let n = conn
        .execute(
            "UPDATE lora_groups SET color = ?1, icon = ?2 WHERE id = ?3",
            params![color, icon, input.id],
        )
        .map_err(es)?;
    if n == 0 {
        return Err("group not found".to_string());
    }
    Ok(())
}

pub fn reorder_lora_groups_inner(dir: &Path, input: ReorderGroupsInput) -> Result<(), String> {
    let mut conn = store::open(dir)?;
    let tx = conn.transaction().map_err(es)?;

    let total: i64 = tx.query_row("SELECT COUNT(*) FROM lora_groups", [], |r| r.get(0)).map_err(es)?;
    let unique: HashSet<&str> = input.ids.iter().map(|id| id.as_str()).collect();
    if input.ids.len() != total as usize || unique.len() != input.ids.len() {
        return Err("group list out of date".to_string());
    }
    let mut stmt = tx.prepare("SELECT 1 FROM lora_groups WHERE id = ?1").map_err(es)?;
    for id in &input.ids {
        if stmt.query_row(params![id], |_| Ok(true)).optional().map_err(es)?.is_none() {
            return Err("group not found".to_string());
        }
    }
    drop(stmt);

    for (sort, id) in input.ids.iter().enumerate() {
        tx.execute(
            "UPDATE lora_groups SET sort = ?1 WHERE id = ?2",
            params![sort as i64, id],
        )
        .map_err(es)?;
    }
    tx.commit().map_err(es)?;
    Ok(())
}

pub fn rename_lora_group_inner(dir: &Path, input: RenameGroupInput) -> Result<(), String> {
    let name = clean_group_name(&input.name)?;
    let conn = store::open(dir)?;
    let n = conn
        .execute("UPDATE lora_groups SET name = ?1 WHERE id = ?2", params![name, input.id])
        .map_err(es)?;
    if n == 0 {
        return Err("group not found".to_string());
    }
    Ok(())
}

pub fn delete_lora_group_inner(dir: &Path, id: &str) -> Result<(), String> {
    let conn = store::open(dir)?;
    let group: (i64, String) = conn
        .query_row("SELECT is_default, name FROM lora_groups WHERE id = ?1", params![id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get(1)?))
        })
        .optional()
        .map_err(es)?
        .ok_or_else(|| "group not found".to_string())?;
    if group.0 != 0 {
        return Err("GROUP_DEFAULT".to_string());
    }

    let default_id = store::default_lora_group_id(&conn)?;
    conn.execute(
        "UPDATE loras SET group_id = ?1 WHERE group_id = ?2",
        params![default_id, id],
    )
    .map_err(es)?;
    conn.execute("DELETE FROM lora_groups WHERE id = ?1", params![id]).map_err(es)?;
    Ok(())
}

pub fn move_loras_inner(dir: &Path, input: MoveCardsInput) -> Result<(), String> {
    if input.ids.is_empty() {
        return Ok(());
    }
    let conn = store::open(dir)?;
    let ok: bool = conn
        .query_row("SELECT 1 FROM lora_groups WHERE id = ?1", params![input.group_id], |_| Ok(true))
        .optional()
        .map_err(es)?
        .unwrap_or(false);
    if !ok {
        return Err("group not found".to_string());
    }

    let placeholders = vec!["?"; input.ids.len()].join(",");
    let sql = format!("UPDATE loras SET group_id = ?1, updated_at = ?2 WHERE id IN ({placeholders})");
    let mut vals: Vec<rusqlite::types::Value> =
        vec![rusqlite::types::Value::Text(input.group_id.clone()), rusqlite::types::Value::Text(now())];
    for id in &input.ids {
        vals.push(rusqlite::types::Value::Text(id.clone()));
    }
    conn.execute(&sql, rusqlite::params_from_iter(vals.iter())).map_err(es)?;
    Ok(())
}

// ---------------------------------------------------------------- tags

pub fn list_lora_tags_inner(dir: &Path) -> Result<Vec<TagCount>, String> {
    let conn = store::open(dir)?;
    let mut stmt = conn
        .prepare(
            "SELECT t.name, COUNT(ct.lora_id) FROM lora_tags t
             LEFT JOIN lora_card_tags ct ON ct.tag_id = t.id
             GROUP BY t.id ORDER BY COUNT(ct.lora_id) DESC, t.name ASC",
        )
        .map_err(es)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(TagCount {
                name: r.get(0)?,
                count: r.get(1)?,
            })
        })
        .map_err(es)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(es)?);
    }
    Ok(out)
}

/// Distinct lora base models on the shelf, counted shelf-wide for the filter
/// list (newest/most-used first).
pub fn list_lora_models_inner(dir: &Path) -> Result<Vec<TagCount>, String> {
    let conn = store::open(dir)?;
    let mut stmt = conn
        .prepare(
            "SELECT TRIM(base_model) AS model, COUNT(*) FROM loras
             WHERE TRIM(base_model) <> ''
             GROUP BY TRIM(base_model) COLLATE NOCASE
             ORDER BY COUNT(*) DESC, model COLLATE NOCASE",
        )
        .map_err(es)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(TagCount {
                name: r.get(0)?,
                count: r.get(1)?,
            })
        })
        .map_err(es)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(es)?);
    }
    Ok(out)
}

// ---------------------------------------------------------------- duplicates

/// Duplicate lookup for the lora shelf: by imported origin key when given,
/// otherwise by the normalized lora name.
pub fn find_lora_duplicates(dir: &Path, input: &DuplicateCheckInput) -> Result<Vec<DuplicateHit>, String> {
    let conn = store::open(dir)?;

    let source_key = input.source_key.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let (col, key) = if let Some(sk) = source_key {
        ("c.source_key", sk.to_string())
    } else {
        let name = input.prompt.as_deref().unwrap_or("").trim();
        if name.is_empty() {
            return Ok(vec![]);
        }
        ("c.text_hash", dedup::text_fingerprint(name))
    };
    let sql = format!(
        "SELECT c.id, c.created_at, c.name, ci.thumb
         FROM loras c
         LEFT JOIN lora_images ci ON ci.id = c.cover_image_id
         WHERE {col} = ?1
         ORDER BY c.created_at DESC
         LIMIT 5"
    );

    let mut stmt = conn.prepare(&sql).map_err(es)?;
    let mapped = stmt
        .query_map(params![key], |r| {
            Ok(DuplicateHit {
                id: r.get(0)?,
                created_at: r.get(1)?,
                prompt: r.get(2)?,
                thumb: r.get(3)?,
            })
        })
        .map_err(es)?;
    Ok(mapped.filter_map(|r| r.ok()).collect())
}

// ---------------------------------------------------------------- commands (thin wrappers)

#[tauri::command]
pub async fn list_loras(
    state: tauri::State<'_, crate::AppState>,
    filter: ListFilter,
) -> Result<Vec<LoraSummary>, String> {
    let dir = state.dir.clone();
    tauri::async_runtime::spawn_blocking(move || list_loras_inner(&dir, &filter))
        .await
        .map_err(es)?
}

#[tauri::command]
pub async fn lora_shelf_index(
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<LoraShelfIndexEntry>, String> {
    let dir = state.dir.clone();
    tauri::async_runtime::spawn_blocking(move || lora_shelf_index_inner(&dir))
        .await
        .map_err(es)?
}

#[tauri::command]
pub fn get_lora(state: tauri::State<'_, crate::AppState>, id: String) -> Result<LoraDetail, String> {
    get_lora_inner(&state.dir, &id)
}

/// Resolves the model file path behind a shelf lora: a manually linked file
/// first, then the installed CivitAI download for its origin.
pub fn lora_file_path_inner(dir: &Path, id: &str) -> Result<String, String> {
    let conn = store::open(dir)?;
    let (source_key, file_path): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT source_key, file_path FROM loras WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| format!("lora not found: {e}"))?;
    lora_model_file(
        dir,
        &source_key.unwrap_or_default(),
        &file_path.unwrap_or_default(),
    )
    .ok_or_else(|| "LORA_FILE_NOT_FOUND".to_string())
}

/// Deletes the installed model file behind a downloaded lora and forgets its
/// `model_downloads` record. The shelf card itself stays; the returned detail
/// reflects the folder without the file (`downloaded` is now false).
#[tauri::command]
pub fn delete_lora_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    id: String,
) -> Result<LoraDetail, String> {
    let path = lora_file_path_inner(&state.dir, &id)?;
    crate::downloads::delete_installed_file(Some(&app), &state.dir, &path)?;
    // A deleted manual link is forgotten too, otherwise the same missing path
    // would keep showing up in the edit form.
    let conn = store::open(&state.dir)?;
    conn.execute("UPDATE loras SET file_path = NULL WHERE id = ?1", params![id])
        .map_err(es)?;
    drop(conn);
    get_lora_inner(&state.dir, &id)
}

// Same reason as `cards::create_card`: a CivitAI LoRA import can stage up to
// 24 previews, and compressing them on the main thread freezes the window for
// as long as the encodes take.
#[tauri::command]
pub async fn create_lora(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    input: NewLoraInput,
) -> Result<LoraDetail, String> {
    let dir = state.dir.clone();
    let dir_for_create = dir.clone();
    let created = tauri::async_runtime::spawn_blocking(move || create_lora_inner(&dir_for_create, input))
        .await
        .map_err(es)??;
    // A newly imported version may already be offered as an update for an
    // older lora of the same CivitAI model; drop it from cached results now.
    crate::lora_updates::reconcile_shelf(&app, &dir);
    Ok(created)
}

#[tauri::command]
pub fn update_lora(state: tauri::State<'_, crate::AppState>, input: UpdateLoraInput) -> Result<LoraDetail, String> {
    update_lora_inner(&state.dir, input)
}

#[tauri::command]
pub fn delete_lora(state: tauri::State<'_, crate::AppState>, id: String) -> Result<(), String> {
    delete_lora_inner(&state.dir, &id)
}

#[tauri::command]
pub async fn add_lora_image(
    state: tauri::State<'_, crate::AppState>,
    lora: String,
    path: String,
) -> Result<ImageInfo, String> {
    let dir = state.dir.clone();
    tauri::async_runtime::spawn_blocking(move || add_lora_image_inner(&dir, &lora, &path))
        .await
        .map_err(es)?
}

#[tauri::command]
pub fn delete_lora_image(state: tauri::State<'_, crate::AppState>, id: String) -> Result<(), String> {
    delete_lora_image_inner(&state.dir, &id)
}

#[tauri::command]
pub fn set_lora_cover(state: tauri::State<'_, crate::AppState>, id: String) -> Result<(), String> {
    set_lora_cover_inner(&state.dir, &id)
}

#[tauri::command]
pub fn set_lora_pinned(
    state: tauri::State<'_, crate::AppState>,
    id: String,
    pinned: bool,
) -> Result<(), String> {
    set_lora_pinned_inner(&state.dir, &id, pinned)
}

#[tauri::command]
pub async fn list_lora_tags(state: tauri::State<'_, crate::AppState>) -> Result<Vec<TagCount>, String> {
    let dir = state.dir.clone();
    tauri::async_runtime::spawn_blocking(move || list_lora_tags_inner(&dir))
        .await
        .map_err(es)?
}

#[tauri::command]
pub async fn list_lora_models(state: tauri::State<'_, crate::AppState>) -> Result<Vec<TagCount>, String> {
    let dir = state.dir.clone();
    tauri::async_runtime::spawn_blocking(move || list_lora_models_inner(&dir))
        .await
        .map_err(es)?
}

#[tauri::command]
pub fn list_lora_groups(state: tauri::State<'_, crate::AppState>) -> Result<Vec<GroupInfo>, String> {
    list_lora_groups_inner(&state.dir)
}

#[tauri::command]
pub fn create_lora_group(state: tauri::State<'_, crate::AppState>, input: NewGroupInput) -> Result<GroupInfo, String> {
    create_lora_group_inner(&state.dir, input)
}

#[tauri::command]
pub fn set_lora_group_style(state: tauri::State<'_, crate::AppState>, input: GroupStyleInput) -> Result<(), String> {
    set_lora_group_style_inner(&state.dir, input)
}

#[tauri::command]
pub fn reorder_lora_groups(state: tauri::State<'_, crate::AppState>, input: ReorderGroupsInput) -> Result<(), String> {
    reorder_lora_groups_inner(&state.dir, input)
}

#[tauri::command]
pub fn rename_lora_group(state: tauri::State<'_, crate::AppState>, input: RenameGroupInput) -> Result<(), String> {
    rename_lora_group_inner(&state.dir, input)
}

#[tauri::command]
pub fn delete_lora_group(state: tauri::State<'_, crate::AppState>, id: String) -> Result<(), String> {
    delete_lora_group_inner(&state.dir, &id)
}

#[tauri::command]
pub fn move_loras(state: tauri::State<'_, crate::AppState>, input: MoveCardsInput) -> Result<(), String> {
    move_loras_inner(&state.dir, input)
}

#[tauri::command]
pub async fn check_lora_duplicates(
    state: tauri::State<'_, crate::AppState>,
    input: DuplicateCheckInput,
) -> Result<Vec<DuplicateHit>, String> {
    let dir = state.dir.clone();
    tauri::async_runtime::spawn_blocking(move || find_lora_duplicates(&dir, &input))
        .await
        .map_err(es)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_string_lists() {
        let v = clean_strings(&["a".into(), " A ".into(), "".into(), "b".into()], 96, 64);
        assert_eq!(v, vec!["a", "b"]);
        assert_eq!(clean_strings(&["x".into()], 96, 0), Vec::<String>::new());
    }

    #[test]
    fn builds_source_urls_for_models_and_versions() {
        assert_eq!(
            lora_source_url("civitai:model:2151066:3129534"),
            "https://civitai.com/models/2151066?modelVersionId=3129534"
        );
        // legacy keys imported before the version was part of the origin
        assert_eq!(
            lora_source_url("civitai:model:2151066"),
            "https://civitai.com/models/2151066"
        );
        assert_eq!(lora_source_url(""), "");
        assert_eq!(lora_source_url("civitai:model:abc"), "");
        assert_eq!(lora_source_url("civitai:model:2151066:abc"), "");
    }

    #[test]
    fn links_manual_model_file_path() {
        let dir = std::env::temp_dir().join(format!("lora-manual-path-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let model = dir.join("my_lora.safetensors");
        std::fs::write(&model, b"weights").unwrap();
        let model_path = model.to_string_lossy().into_owned();

        let created = create_lora_inner(
            &dir,
            NewLoraInput {
                name: "Manual lora".into(),
                base_model: String::new(),
                version_name: String::new(),
                published_at: String::new(),
                usage_tips: vec![],
                trigger_words: vec![],
                description: String::new(),
                primary_tag: None,
                note: String::new(),
                rating: 0,
                tags: vec![],
                images: vec![],
                group_id: None,
                source_key: None,
                file_path: String::new(),
            },
        )
        .unwrap();
        assert!(!created.downloaded);

        let base_input = UpdateLoraInput {
            id: created.id.clone(),
            name: created.name.clone(),
            base_model: String::new(),
            usage_tips: vec![],
            trigger_words: vec![],
            description: String::new(),
            primary_tag: None,
            note: String::new(),
            rating: 0,
            tags: vec![],
            file_path: model_path.clone(),
        };
        let updated = update_lora_inner(&dir, UpdateLoraInput { file_path: model_path.clone(), ..base_input.clone() }).unwrap();
        assert!(updated.downloaded);
        assert_eq!(updated.downloaded_path.as_deref(), Some(model_path.as_str()));
        assert_eq!(updated.file_path, model_path);
        assert_eq!(lora_file_path_inner(&dir, &created.id).unwrap(), model_path);

        let filter = ListFilter {
            q: None,
            tags: vec![],
            match_all_tags: false,
            min_rating: 0,
            sort: None,
            group_id: None,
            models: vec![],
        };
        let listed = list_loras_inner(&dir, &filter).unwrap();
        assert!(listed.iter().find(|l| l.id == created.id).unwrap().downloaded);

        // A missing path is rejected instead of silently linking nothing.
        let missing = dir.join("missing.safetensors").to_string_lossy().into_owned();
        let err = update_lora_inner(&dir, UpdateLoraInput { file_path: missing, ..base_input.clone() })
            .err()
            .unwrap();
        assert_eq!(err, "LORA_FILE_NOT_FOUND");

        // Clearing the path drops the badge again.
        let cleared = update_lora_inner(&dir, UpdateLoraInput { file_path: String::new(), ..base_input }).unwrap();
        assert!(!cleared.downloaded);
        assert_eq!(cleared.downloaded_path, None);
        assert_eq!(cleared.file_path, "");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shelf_index_flags_downloaded_loras() {
        let dir = std::env::temp_dir().join(format!("lora-shelf-index-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let manual_file = dir.join("manual.safetensors");
        std::fs::write(&manual_file, b"weights").unwrap();
        let manual = create_lora_inner(
            &dir,
            NewLoraInput {
                name: "Manual lora".into(),
                base_model: String::new(),
                version_name: String::new(),
                published_at: String::new(),
                usage_tips: vec![],
                trigger_words: vec![],
                description: String::new(),
                primary_tag: None,
                note: String::new(),
                rating: 0,
                tags: vec![],
                images: vec![],
                group_id: None,
                source_key: None,
                file_path: String::new(),
            },
        )
        .unwrap();
        let manual_path = manual_file.to_string_lossy().into_owned();
        update_lora_inner(
            &dir,
            UpdateLoraInput {
                id: manual.id,
                name: manual.name,
                base_model: manual.base_model,
                usage_tips: vec![],
                trigger_words: vec![],
                description: String::new(),
                primary_tag: None,
                note: String::new(),
                rating: 0,
                tags: vec![],
                file_path: manual_path.clone(),
            },
        )
        .unwrap();

        create_lora_inner(
            &dir,
            NewLoraInput {
                name: "Shelf only".into(),
                base_model: String::new(),
                version_name: String::new(),
                published_at: String::new(),
                usage_tips: vec![],
                trigger_words: vec![],
                description: String::new(),
                primary_tag: None,
                note: String::new(),
                rating: 0,
                tags: vec![],
                images: vec![],
                group_id: None,
                source_key: Some("civitai:model:10:20".into()),
                file_path: String::new(),
            },
        )
        .unwrap();

        let installed_file = dir.join("civitai.safetensors");
        std::fs::write(&installed_file, b"weights").unwrap();
        create_lora_inner(
            &dir,
            NewLoraInput {
                name: "Installed".into(),
                base_model: String::new(),
                version_name: String::new(),
                published_at: String::new(),
                usage_tips: vec![],
                trigger_words: vec![],
                description: String::new(),
                primary_tag: None,
                note: String::new(),
                rating: 0,
                tags: vec![],
                images: vec![],
                group_id: None,
                source_key: Some("civitai:model:30:40".into()),
                file_path: String::new(),
            },
        )
        .unwrap();
        store::open(&dir)
            .unwrap()
            .execute(
                "INSERT INTO model_downloads
                    (id, model_id, version_id, file_id, model_name, version_name, kind, file_name,
                     target_subdir, target_path, total_bytes, created_at, completed_at)
                 VALUES (?1, 30, 40, 0, 'Installed', 'v1', 'lora', 'civitai.safetensors',
                         'loras', ?2, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                params!["dl-1", installed_file.to_string_lossy().into_owned()],
            )
            .unwrap();

        let index = lora_shelf_index_inner(&dir).unwrap();
        let entry = |name: &str| index.iter().find(|e| e.name == name).unwrap();
        assert!(entry("Manual lora").downloaded);
        assert_eq!(entry("Manual lora").source_key, "");
        assert!(!entry("Shelf only").downloaded);
        assert_eq!(entry("Shelf only").source_key, "civitai:model:10:20");
        assert!(entry("Installed").downloaded);
        assert_eq!(entry("Installed").source_key, "civitai:model:30:40");

        let _ = std::fs::remove_dir_all(&dir);
    }
}


#[cfg(test)]
mod repro {
    use super::*;
    use crate::models::NewLoraInput;

    #[test]
    fn delete_lora_clears_duplicate_hits() {
        let dir = std::env::temp_dir().join(format!("repro-lora-dup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let input = NewLoraInput {
            name: "Aunt Cass".into(),
            base_model: "Krea 2".into(),
            version_name: String::new(),
            published_at: String::new(),
            usage_tips: vec![],
            trigger_words: vec!["c4ss".into()],
            description: "desc".into(),
            primary_tag: None,
            note: String::new(),
            rating: 0,
            tags: vec![],
            images: vec![],
            group_id: None,
            source_key: Some("civitai:model/2846111".into()),
            file_path: String::new(),
        };
        let created = create_lora_inner(&dir, input).unwrap();

        let check = crate::models::DuplicateCheckInput {
            prompt: None,
            source_key: Some("civitai:model/2846111".into()),
        };
        let hits = find_lora_duplicates(&dir, &check).unwrap();
        assert_eq!(hits.len(), 1, "before delete a duplicate must be found");

        delete_lora_inner(&dir, &created.id).unwrap();

        let hits = find_lora_duplicates(&dir, &check).unwrap();
        assert!(hits.is_empty(), "after delete there must be no duplicates");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn created_lora_with_file_path_is_downloaded_in_index_and_detail() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-lora-create-file-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let model_file = dir.join("installed.safetensors");
        std::fs::write(&model_file, b"weights").unwrap();
        let model_path = model_file.to_string_lossy().into_owned();

        let created = create_lora_inner(
            &dir,
            NewLoraInput {
                name: "Installed lora".into(),
                base_model: "Krea 2".into(),
                version_name: "v1.0".into(),
                published_at: String::new(),
                usage_tips: vec![],
                trigger_words: vec!["trig".into()],
                description: String::new(),
                primary_tag: None,
                note: String::new(),
                rating: 0,
                tags: vec![],
                images: vec![],
                group_id: None,
                source_key: Some("civitai:model:10:20".into()),
                file_path: model_path.clone(),
            },
        )
        .unwrap();
        assert_eq!(created.file_path, model_path);
        assert_eq!(created.version_name, "v1.0");
        assert_eq!(get_lora_inner(&dir, &created.id).unwrap().version_name, "v1.0");
        assert!(created.downloaded);
        assert_eq!(created.downloaded_path.as_deref(), Some(model_path.as_str()));

        let index = lora_shelf_index_inner(&dir).unwrap();
        let entry = index
            .iter()
            .find(|e| e.source_key == "civitai:model:10:20")
            .unwrap();
        assert!(entry.downloaded);
        assert_eq!(entry.name, "Installed lora");

        // Blank file_path stays empty rather than storing whitespace.
        let plain = create_lora_inner(
            &dir,
            NewLoraInput {
                name: "Plain lora".into(),
                base_model: String::new(),
                version_name: String::new(),
                published_at: String::new(),
                usage_tips: vec![],
                trigger_words: vec![],
                description: String::new(),
                primary_tag: None,
                note: String::new(),
                rating: 0,
                tags: vec![],
                images: vec![],
                group_id: None,
                source_key: Some("civitai:model:30:40".into()),
                file_path: "  ".into(),
            },
        )
        .unwrap();
        assert_eq!(plain.file_path, "");
        assert!(!plain.downloaded);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
