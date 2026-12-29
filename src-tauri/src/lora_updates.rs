//! LoraShelf update check: for every shelf LoRA with a CivitAI origin, fetch
//! the model's version list and report newer versions built for the same base
//! model as the installed version. State lives in memory (like the download /
//! scan managers), results accumulate per lora across runs, and model payloads
//! are cached briefly so several loras of one model cost a single request.

use crate::civitai;
use crate::store;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::Emitter;

pub const LORA_UPDATES_STATE_EVENT: &str = "lora-updates-state";

const UPDATE_WORKERS: usize = 4;
const PROGRESS_THROTTLE_MS: u128 = 110;
const MODEL_CACHE_TTL: Duration = Duration::from_secs(300);

// ---------------------------------------------------------------- wire types

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoraUpdateVersion {
    pub id: i64,
    pub name: String,
    pub base_model: String,
    pub published_at: String,
    pub url: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoraUpdateResult {
    pub lora_id: String,
    pub lora_name: String,
    pub model_id: i64,
    pub current_version_id: Option<i64>,
    pub current_version_name: String,
    pub base_model: String,
    pub group_id: String,
    pub versions: Vec<LoraUpdateVersion>,
    /// ok | up_to_date | no_source | not_found | error
    pub status: String,
    pub error: Option<String>,
    pub checked_at: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LoraUpdateState {
    /// idle | checking | done | cancelled | error
    pub status: String,
    /// all | group | lora | ""
    pub scope: String,
    pub group_id: Option<String>,
    pub lora_id: Option<String>,
    pub current: usize,
    pub total: usize,
    pub updates_found: usize,
    pub up_to_date: usize,
    pub no_source: usize,
    pub not_found: usize,
    pub failed: usize,
    pub current_lora: String,
    pub error: Option<String>,
    pub checked_at: Option<String>,
    pub results: Vec<LoraUpdateResult>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LoraUpdatesCheckInput {
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub lora_id: Option<String>,
}

// ---------------------------------------------------------------- manager

struct UpdateManager {
    status: String,
    scope: String,
    group_id: Option<String>,
    lora_id: Option<String>,
    current: usize,
    total: usize,
    updates_found: usize,
    up_to_date: usize,
    no_source: usize,
    not_found: usize,
    failed: usize,
    current_lora: String,
    error: Option<String>,
    checked_at: Option<String>,
    results: HashMap<String, LoraUpdateResult>,
    /// Result ids written by the latest (or currently running) check. The
    /// summary counters describe only that run; reconciliation adjusts them
    /// only for members of this set.
    latest_ids: HashSet<String>,
    /// Monotonic run token: late workers from a cancelled run must not touch
    /// the state of a newer run.
    run_id: u64,
    cancel: Option<Arc<AtomicBool>>,
    last_emit: Instant,
}

fn manager() -> MutexGuard<'static, UpdateManager> {
    static MANAGER: OnceLock<Mutex<UpdateManager>> = OnceLock::new();
    let m = MANAGER.get_or_init(|| {
        Mutex::new(UpdateManager {
            status: "idle".to_string(),
            scope: String::new(),
            group_id: None,
            lora_id: None,
            current: 0,
            total: 0,
            updates_found: 0,
            up_to_date: 0,
            no_source: 0,
            not_found: 0,
            failed: 0,
            current_lora: String::new(),
            error: None,
            checked_at: None,
            results: HashMap::new(),
            latest_ids: HashSet::new(),
            run_id: 0,
            cancel: None,
            last_emit: Instant::now(),
        })
    });
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn snapshot_locked(m: &UpdateManager) -> LoraUpdateState {
    let mut results: Vec<LoraUpdateResult> = m.results.values().cloned().collect();
    results.sort_by(|a, b| a.lora_id.cmp(&b.lora_id));
    LoraUpdateState {
        status: m.status.clone(),
        scope: m.scope.clone(),
        group_id: m.group_id.clone(),
        lora_id: m.lora_id.clone(),
        current: m.current,
        total: m.total,
        updates_found: m.updates_found,
        up_to_date: m.up_to_date,
        no_source: m.no_source,
        not_found: m.not_found,
        failed: m.failed,
        current_lora: m.current_lora.clone(),
        error: m.error.clone(),
        checked_at: m.checked_at.clone(),
        results,
    }
}

fn emit_state(app: &tauri::AppHandle) {
    let payload = {
        let mut m = manager();
        m.last_emit = Instant::now();
        snapshot_locked(&m)
    };
    let _ = app.emit(LORA_UPDATES_STATE_EVENT, &payload);
}

/// Emits at most once per throttle window unless `force`; ignores calls from a
/// superseded run.
fn emit_throttled(app: &tauri::AppHandle, run_id: u64, force: bool) {
    let payload = {
        let mut m = manager();
        if m.run_id != run_id {
            return;
        }
        let now = Instant::now();
        if !force && now.duration_since(m.last_emit).as_millis() < PROGRESS_THROTTLE_MS {
            return;
        }
        m.last_emit = now;
        snapshot_locked(&m)
    };
    let _ = app.emit(LORA_UPDATES_STATE_EVENT, &payload);
}

fn finalize_check(app: &tauri::AppHandle, run_id: u64, status: &str, error: Option<String>) {
    let changed = {
        let mut m = manager();
        if m.run_id != run_id {
            return;
        }
        if m.status == "cancelled" {
            // Cancellation already finalized the public state; let the worker
            // wind down quietly instead of bumping counters again.
            m.cancel = None;
            false
        } else {
            m.status = status.to_string();
            m.error = error;
            m.current_lora.clear();
            m.cancel = None;
            m.checked_at = Some(now_iso());
            true
        }
    };
    if changed {
        emit_state(app);
    }
}

// ---------------------------------------------------------------- source keys

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ParsedModelKey {
    pub model_id: i64,
    pub version_id: Option<i64>,
}

/// `civitai:model:<modelId>:<versionId>` (pinned), the legacy versionless
/// `civitai:model:<modelId>`, and the legacy slash origin `civitai:model/<modelId>`
/// (mirrors the shelf index parser: `civitai:model[:/]<modelId>[:<versionId>]`).
pub(crate) fn parse_civitai_model_key(raw: &str) -> Option<ParsedModelKey> {
    const PREFIX: &str = "civitai:model";
    let raw = raw.trim();
    if raw.len() <= PREFIX.len() {
        return None;
    }
    let head = raw.get(..PREFIX.len())?;
    if !head.eq_ignore_ascii_case(PREFIX) {
        return None;
    }
    let rest = &raw[PREFIX.len()..];
    let sep = rest.chars().next()?;
    if sep != ':' && sep != '/' {
        return None;
    }
    let rest = &rest[1..];
    let (model_raw, version_raw) = match rest.split_once(':') {
        Some((m, v)) => (m, Some(v)),
        None => (rest, None),
    };
    if model_raw.is_empty() || !model_raw.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let model_id: i64 = model_raw.parse().ok().filter(|id| *id > 0)?;
    let version_id = match version_raw {
        Some(v) => {
            if v.is_empty() || !v.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            Some(v.parse::<i64>().ok().filter(|id| *id > 0)?)
        }
        None => None,
    };
    Some(ParsedModelKey {
        model_id,
        version_id,
    })
}

// ---------------------------------------------------------------- shelf versions

/// Versions already present in the LoraShelf for each CivitAI model. Newer
/// imports store a pinned version id; legacy versionless keys fall back to
/// their `published_at` matching a model version's timestamp.
#[derive(Clone, Debug, Default)]
struct ShelfInstalled {
    pinned: HashMap<i64, HashSet<i64>>,
    legacy_ts: HashMap<i64, HashSet<i64>>,
}

fn load_shelf_installed(conn: &rusqlite::Connection) -> Result<ShelfInstalled, String> {
    let mut out = ShelfInstalled::default();
    let mut stmt = conn
        .prepare("SELECT source_key, published_at FROM loras")
        .map_err(crate::models::es)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, Option<String>>(1)?,
            ))
        })
        .map_err(crate::models::es)?;
    for row in rows {
        let (key, published_at) = row.map_err(crate::models::es)?;
        let Some(parsed) = key.as_deref().and_then(parse_civitai_model_key) else {
            continue;
        };
        match parsed.version_id {
            Some(vid) => {
                out.pinned.entry(parsed.model_id).or_default().insert(vid);
            }
            None => {
                if let Some(ts) = parse_published_ts(published_at.as_deref().unwrap_or_default()) {
                    out.legacy_ts.entry(parsed.model_id).or_default().insert(ts);
                }
            }
        }
    }
    Ok(out)
}

fn installed_versions_for_model(
    shelf: &ShelfInstalled,
    model_id: i64,
    versions: &[VersionCandidate],
) -> HashSet<i64> {
    let mut set = shelf.pinned.get(&model_id).cloned().unwrap_or_default();
    if let Some(ts_set) = shelf.legacy_ts.get(&model_id) {
        for v in versions {
            if let Some(ts) = v.published_ts {
                if ts_set.contains(&ts) {
                    set.insert(v.id);
                }
            }
        }
    }
    set
}

// ---------------------------------------------------------------- matching

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct VersionCandidate {
    pub id: i64,
    pub name: String,
    pub base_model: String,
    pub published_at: String,
    pub published_ts: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct UpdateEvaluation {
    /// ok | up_to_date | no_source
    pub status: String,
    pub current_version_id: Option<i64>,
    pub current_version_name: String,
    pub base_model: String,
    pub versions: Vec<LoraUpdateVersion>,
}

fn text_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

/// RFC3339 (with or without fractional seconds), naive ISO timestamps, and
/// plain dates all collapse to UTC milliseconds.
pub(crate) fn parse_published_ts(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f") {
        return Some(dt.and_utc().timestamp_millis());
    }
    if let Ok(d) = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return d
            .and_hms_opt(0, 0, 0)
            .map(|dt| dt.and_utc().timestamp_millis());
    }
    None
}

/// Case/whitespace-insensitive key for base model families ("Krea 2",
/// " Krea   2 " → "krea 2"); empty when nothing is left.
pub(crate) fn normalize_base_model(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Extract the version list from a `/api/v1/models/{id}` payload.
pub(crate) fn model_versions(payload: &Value) -> Vec<VersionCandidate> {
    let Some(arr) = payload.get("modelVersions").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for v in arr {
        let Some(id) = v.get("id").and_then(|x| x.as_i64()) else {
            continue;
        };
        if id <= 0 || !seen.insert(id) {
            continue;
        }
        let published_at = text_of(v.get("publishedAt"));
        let published_ts = parse_published_ts(&published_at);
        out.push(VersionCandidate {
            id,
            name: text_of(v.get("name")),
            base_model: text_of(v.get("baseModel")),
            published_at,
            published_ts,
        });
    }
    out
}

/// Decide whether the model has newer versions built for the same base model.
///
/// The installed version comes from the pinned version id when the origin key
/// carries one; legacy versionless origins use the row's `published_at` as
/// their baseline. A candidate is newer when its `publishedAt` is strictly
/// later than the installed version's; when either timestamp is missing we
/// fall back to comparing version ids.
pub(crate) fn evaluate_update(
    model_id: i64,
    versions: &[VersionCandidate],
    installed_version_id: Option<i64>,
    row_base_model: &str,
    row_published_at: &str,
    installed_in_shelf: &HashSet<i64>,
) -> UpdateEvaluation {
    let row_base = row_base_model.trim().to_string();
    let row_ts = parse_published_ts(row_published_at);

    let installed_by_id =
        installed_version_id.and_then(|vid| versions.iter().find(|v| v.id == vid));
    let installed_by_ts = if installed_version_id.is_none() {
        row_ts.and_then(|ts| versions.iter().find(|v| v.published_ts == Some(ts)))
    } else {
        None
    };
    let installed = installed_by_id.or(installed_by_ts);

    let base_raw = if !row_base.is_empty() {
        row_base
    } else if let Some(m) = installed {
        m.base_model.trim().to_string()
    } else {
        String::new()
    };
    let base_norm = normalize_base_model(&base_raw);
    let current_version_id = installed_version_id.or_else(|| installed.map(|m| m.id));
    let current_version_name = installed.map(|m| m.name.clone()).unwrap_or_default();

    if base_norm.is_empty() {
        return UpdateEvaluation {
            status: "no_source".to_string(),
            current_version_id,
            current_version_name,
            base_model: base_raw,
            versions: Vec::new(),
        };
    }

    let baseline_ts = match installed_version_id {
        Some(_) => installed_by_id.and_then(|m| m.published_ts).or(row_ts),
        None => row_ts,
    };
    // A legacy origin without any timestamp has no baseline at all.
    if installed_version_id.is_none() && baseline_ts.is_none() {
        return UpdateEvaluation {
            status: "no_source".to_string(),
            current_version_id,
            current_version_name,
            base_model: base_raw,
            versions: Vec::new(),
        };
    }

    let mut newer: Vec<&VersionCandidate> = versions
        .iter()
        .filter(|c| normalize_base_model(&c.base_model) == base_norm)
        // Versions already added to LoraShelf (e.g. the newer one the user
        // just installed) are no longer offered as an update.
        .filter(|c| Some(c.id) != current_version_id && !installed_in_shelf.contains(&c.id))
        .filter(|c| {
            match (c.published_ts, baseline_ts) {
                (Some(ct), Some(it)) => ct > it,
                _ => match current_version_id {
                    Some(iid) => c.id > iid,
                    None => false,
                },
            }
        })
        .collect();
    // Newest first; versions without a timestamp sink to the bottom.
    newer.sort_by(|a, b| {
        b.published_ts
            .cmp(&a.published_ts)
            .then_with(|| b.id.cmp(&a.id))
    });

    let updates: Vec<LoraUpdateVersion> = newer
        .into_iter()
        .map(|c| LoraUpdateVersion {
            id: c.id,
            name: c.name.clone(),
            base_model: c.base_model.clone(),
            published_at: c.published_at.clone(),
            url: format!("https://civitai.com/models/{model_id}?modelVersionId={}", c.id),
        })
        .collect();

    UpdateEvaluation {
        status: if updates.is_empty() {
            "up_to_date".to_string()
        } else {
            "ok".to_string()
        },
        current_version_id,
        current_version_name,
        base_model: base_raw,
        versions: updates,
    }
}

// ---------------------------------------------------------------- model cache

#[derive(Clone)]
struct CachedModel {
    at: Instant,
    payload: Option<Value>,
}

fn cached_model_for_update(
    agent: &ureq::Agent,
    api_key: &str,
    model_id: i64,
) -> Result<Option<Value>, String> {
    static CACHE: OnceLock<Mutex<HashMap<i64, CachedModel>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    {
        let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = guard.get(&model_id) {
            if hit.at.elapsed() < MODEL_CACHE_TTL {
                return Ok(hit.payload.clone());
            }
        }
    }
    let fetched = civitai::fetch_model_for_update(agent, model_id, api_key)?;
    {
        let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, v| v.at.elapsed() < MODEL_CACHE_TTL);
        guard.insert(
            model_id,
            CachedModel {
                at: Instant::now(),
                payload: fetched.clone(),
            },
        );
    }
    Ok(fetched)
}

// ---------------------------------------------------------------- targets

#[derive(Clone, Debug)]
struct UpdateTarget {
    lora_id: String,
    lora_name: String,
    base_model: String,
    published_at: String,
    group_id: String,
    source_key: String,
}

fn load_targets(dir: &Path, input: &LoraUpdatesCheckInput) -> Result<Vec<UpdateTarget>, String> {
    let conn = store::open(dir)?;
    // Backfills legacy NULL groups onto the default group so a group check
    // sees every lora the shelf shows in that group.
    let default_group = store::default_lora_group_id(&conn)?;
    let lora_id = input
        .lora_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let group_id = input
        .group_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<UpdateTarget> {
        Ok(UpdateTarget {
            lora_id: r.get(0)?,
            lora_name: r.get(1)?,
            base_model: r.get(2)?,
            published_at: r.get(3)?,
            group_id: r
                .get::<_, Option<String>>(4)?
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| default_group.clone()),
            source_key: r
                .get::<_, Option<String>>(5)?
                .unwrap_or_default()
                .trim()
                .to_string(),
        })
    };
    let cols = "SELECT id, name, base_model, published_at, group_id, source_key FROM loras";
    let mut out = Vec::new();
    if let Some(id) = lora_id {
        let mut stmt = conn
            .prepare(&format!("{cols} WHERE id = ?1"))
            .map_err(crate::models::es)?;
        let rows = stmt.query_map(rusqlite::params![id], map_row).map_err(crate::models::es)?;
        for row in rows {
            out.push(row.map_err(crate::models::es)?);
        }
    } else if let Some(gid) = group_id {
        let mut stmt = conn
            .prepare(&format!(
                "{cols} WHERE group_id = ?1 OR (group_id IS NULL AND ?1 = ?2) ORDER BY name COLLATE NOCASE, id"
            ))
            .map_err(crate::models::es)?;
        let rows = stmt
            .query_map(rusqlite::params![gid, default_group], map_row)
            .map_err(crate::models::es)?;
        for row in rows {
            out.push(row.map_err(crate::models::es)?);
        }
    } else {
        let mut stmt = conn
            .prepare(&format!("{cols} ORDER BY name COLLATE NOCASE, id"))
            .map_err(crate::models::es)?;
        let rows = stmt.query_map([], map_row).map_err(crate::models::es)?;
        for row in rows {
            out.push(row.map_err(crate::models::es)?);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------- checking

fn build_result(
    target: &UpdateTarget,
    checked_at: &str,
    status: &str,
    model_id: i64,
    current_version_id: Option<i64>,
    current_version_name: String,
    base_model: String,
    versions: Vec<LoraUpdateVersion>,
    error: Option<String>,
) -> LoraUpdateResult {
    LoraUpdateResult {
        lora_id: target.lora_id.clone(),
        lora_name: target.lora_name.clone(),
        model_id,
        current_version_id,
        current_version_name,
        base_model,
        group_id: target.group_id.clone(),
        versions,
        status: status.to_string(),
        error,
        checked_at: checked_at.to_string(),
    }
}

fn check_target(
    agent: &ureq::Agent,
    api_key: &str,
    target: &UpdateTarget,
    shelf: &ShelfInstalled,
    cancel: &AtomicBool,
) -> Option<LoraUpdateResult> {
    let checked_at = now_iso();
    let Some(parsed) = parse_civitai_model_key(&target.source_key) else {
        return Some(build_result(
            target,
            &checked_at,
            "no_source",
            0,
            None,
            String::new(),
            target.base_model.trim().to_string(),
            Vec::new(),
            None,
        ));
    };
    if cancel.load(Ordering::Relaxed) {
        return None;
    }
    let payload = match cached_model_for_update(agent, api_key, parsed.model_id) {
        Ok(Some(v)) => v,
        Ok(None) => {
            return Some(build_result(
                target,
                &checked_at,
                "not_found",
                parsed.model_id,
                parsed.version_id,
                String::new(),
                target.base_model.trim().to_string(),
                Vec::new(),
                None,
            ));
        }
        Err(e) => {
            return Some(build_result(
                target,
                &checked_at,
                "error",
                parsed.model_id,
                parsed.version_id,
                String::new(),
                target.base_model.trim().to_string(),
                Vec::new(),
                Some(e),
            ));
        }
    };
    if cancel.load(Ordering::Relaxed) {
        return None;
    }
    let versions = model_versions(&payload);
    let installed_in_shelf = installed_versions_for_model(shelf, parsed.model_id, &versions);
    let eval = evaluate_update(
        parsed.model_id,
        &versions,
        parsed.version_id,
        &target.base_model,
        &target.published_at,
        &installed_in_shelf,
    );
    Some(build_result(
        target,
        &checked_at,
        &eval.status,
        parsed.model_id,
        eval.current_version_id,
        eval.current_version_name,
        eval.base_model,
        eval.versions,
        None,
    ))
}

/// Persists version names learned from checks so loras imported before the
/// column existed show their version without another network request.
fn backfill_version_names(data_dir: &Path) {
    let names: Vec<(String, String)> = {
        let m = manager();
        m.results
            .values()
            .filter_map(|r| {
                let name = r.current_version_name.trim();
                (!name.is_empty()).then(|| (r.lora_id.clone(), name.to_string()))
            })
            .collect()
    };
    if names.is_empty() {
        return;
    }
    let Ok(conn) = store::open(data_dir) else {
        return;
    };
    for (lora_id, version_name) in names {
        let _ = conn.execute(
            "UPDATE loras SET version_name = ?1
             WHERE id = ?2 AND TRIM(COALESCE(version_name, '')) = ''",
            rusqlite::params![version_name, lora_id],
        );
    }
}

fn reconcile_shelf_inner(dir: &Path) -> bool {
    let Ok(conn) = store::open(dir) else {
        return false;
    };
    let Ok(shelf) = load_shelf_installed(&conn) else {
        return false;
    };
    let existing: HashSet<String> = {
        let query = (|| -> Result<HashSet<String>, String> {
            let mut stmt = conn.prepare("SELECT id FROM loras").map_err(crate::models::es)?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(crate::models::es)?;
            let mut ids = HashSet::new();
            for row in rows {
                ids.insert(row.map_err(crate::models::es)?);
            }
            Ok(ids)
        })();
        match query {
            Ok(ids) => ids,
            Err(_) => return false,
        }
    };

    let mut installed = shelf.pinned;
    let mut m = manager();
    // A versionless legacy lora resolves its installed id during the check;
    // reuse that verdict so its version also counts as present in the shelf.
    for result in m.results.values() {
        if result.model_id <= 0 || !existing.contains(&result.lora_id) {
            continue;
        }
        if let Some(vid) = result.current_version_id {
            installed.entry(result.model_id).or_default().insert(vid);
        }
    }

    let mut changed = false;
    let ids: Vec<String> = m.results.keys().cloned().collect();
    for id in ids {
        let Some(result) = m.results.get(&id).cloned() else {
            continue;
        };
        if result.status != "ok" || result.model_id <= 0 {
            continue;
        }
        let Some(shelf_versions) = installed.get(&result.model_id) else {
            continue;
        };
        let before = result.versions.len();
        let mut versions = result.versions.clone();
        versions.retain(|v| !shelf_versions.contains(&v.id));
        if versions.len() == before {
            continue;
        }
        let mut updated = result;
        updated.versions = versions;
        if updated.versions.is_empty() {
            updated.status = "up_to_date".to_string();
            if m.latest_ids.contains(&id) {
                m.updates_found = m.updates_found.saturating_sub(1);
                m.up_to_date += 1;
            }
        }
        m.results.insert(id, updated);
        changed = true;
    }
    changed
}

/// Re-filters accumulated update results after the shelf changes (for example
/// a newer version was just imported) and emits the updated snapshot.
pub fn reconcile_shelf(app: &tauri::AppHandle, dir: &Path) {
    if reconcile_shelf_inner(dir) {
        emit_state(app);
    }
}

fn run_check(
    app: tauri::AppHandle,
    data_dir: std::path::PathBuf,
    targets: Vec<UpdateTarget>,
    cancel: Arc<AtomicBool>,
    run_id: u64,
) {
    if targets.is_empty() {
        finalize_check(&app, run_id, "done", None);
        return;
    }
    let api_key = store::open(&data_dir)
        .and_then(|c| store::read_civitai_key(&c))
        .unwrap_or_default();
    let shelf = store::open(&data_dir)
        .and_then(|c| load_shelf_installed(&c))
        .unwrap_or_default();
    let next = AtomicUsize::new(0);
    let workers = UPDATE_WORKERS.min(targets.len()).max(1);
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let agent = civitai::agent();
                loop {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    let Some(target) = targets.get(idx) else {
                        break;
                    };
                    {
                        let mut m = manager();
                        if m.run_id != run_id {
                            break;
                        }
                        m.current_lora = target.lora_name.clone();
                    }
                    emit_throttled(&app, run_id, false);

                    let Some(result) = check_target(&agent, &api_key, target, &shelf, &cancel) else {
                        break;
                    };
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    {
                        let mut m = manager();
                        if m.run_id != run_id {
                            break;
                        }
                        m.current += 1;
                        match result.status.as_str() {
                            "ok" => m.updates_found += 1,
                            "up_to_date" => m.up_to_date += 1,
                            "no_source" => m.no_source += 1,
                            "not_found" => m.not_found += 1,
                            _ => m.failed += 1,
                        }
                        m.current_lora = target.lora_name.clone();
                        m.latest_ids.insert(result.lora_id.clone());
                        m.results.insert(result.lora_id.clone(), result);
                    }
                    emit_throttled(&app, run_id, false);
                }
            });
        }
    });
    backfill_version_names(&data_dir);
    if cancel.load(Ordering::Relaxed) {
        finalize_check(&app, run_id, "cancelled", None);
    } else {
        finalize_check(&app, run_id, "done", None);
    }
    reconcile_shelf(&app, &data_dir);
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub async fn lora_updates_check(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    input: LoraUpdatesCheckInput,
) -> Result<LoraUpdateState, String> {
    let data_dir = state.dir.clone();
    let targets = load_targets(&data_dir, &input)?;
    let lora_id = input
        .lora_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let group_id = input
        .group_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let scope = if lora_id.is_some() {
        "lora"
    } else if group_id.is_some() {
        "group"
    } else {
        "all"
    };

    let cancel = Arc::new(AtomicBool::new(false));
    let initial = {
        let mut m = manager();
        if m.status == "checking" {
            return Err("LORA_UPDATES_RUNNING".to_string());
        }
        m.run_id += 1;
        m.status = "checking".to_string();
        m.scope = scope.to_string();
        m.group_id = group_id;
        m.lora_id = lora_id;
        m.current = 0;
        m.total = targets.len();
        m.updates_found = 0;
        m.up_to_date = 0;
        m.no_source = 0;
        m.not_found = 0;
        m.failed = 0;
        m.current_lora = String::new();
        m.error = None;
        m.checked_at = None;
        m.latest_ids.clear();
        m.cancel = Some(cancel.clone());
        m.last_emit = Instant::now() - Duration::from_secs(1);
        (m.run_id, snapshot_locked(&m))
    };
    let (run_id, initial_state) = initial;
    let _ = app.emit(LORA_UPDATES_STATE_EVENT, &initial_state);

    let app_for_thread = app.clone();
    let spawn = std::thread::Builder::new()
        .name("lora-updates".to_string())
        .spawn(move || run_check(app_for_thread, data_dir, targets, cancel, run_id));
    if let Err(e) = spawn {
        let msg = format!("LORA_UPDATES_SPAWN: {e}");
        let mut m = manager();
        if m.run_id == run_id {
            m.status = "error".to_string();
            m.error = Some(msg.clone());
            m.cancel = None;
            m.checked_at = Some(now_iso());
        }
        drop(m);
        emit_state(&app);
        return Err(msg);
    }
    Ok(initial_state)
}

#[tauri::command]
pub fn lora_updates_state() -> LoraUpdateState {
    let m = manager();
    snapshot_locked(&m)
}

#[tauri::command]
pub fn lora_updates_cancel(app: tauri::AppHandle) -> LoraUpdateState {
    let snapshot = {
        let mut m = manager();
        if m.status == "checking" {
            if let Some(cancel) = &m.cancel {
                cancel.store(true, Ordering::Relaxed);
            }
            m.status = "cancelled".to_string();
            m.cancel = None;
            m.current_lora.clear();
            m.checked_at = Some(now_iso());
            snapshot_locked(&m)
        } else {
            return snapshot_locked(&m);
        }
    };
    let _ = app.emit(LORA_UPDATES_STATE_EVENT, &snapshot);
    snapshot
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cand(id: i64, name: &str, base: &str, published: &str) -> VersionCandidate {
        VersionCandidate {
            id,
            name: name.to_string(),
            base_model: base.to_string(),
            published_at: published.to_string(),
            published_ts: parse_published_ts(published),
        }
    }

    #[test]
    fn parses_model_source_keys() {
        assert_eq!(
            parse_civitai_model_key("civitai:model:2151066:3129534"),
            Some(ParsedModelKey { model_id: 2151066, version_id: Some(3129534) })
        );
        assert_eq!(
            parse_civitai_model_key("civitai:model:2151066"),
            Some(ParsedModelKey { model_id: 2151066, version_id: None })
        );
        // legacy slash origin: `civitai:model/<modelId>` (optionally pinned)
        assert_eq!(
            parse_civitai_model_key("civitai:model/2846111"),
            Some(ParsedModelKey { model_id: 2846111, version_id: None })
        );
        assert_eq!(
            parse_civitai_model_key("civitai:model/2846111:3129534"),
            Some(ParsedModelKey { model_id: 2846111, version_id: Some(3129534) })
        );
        assert_eq!(parse_civitai_model_key("civitai:model:2151066:"), None);
        assert_eq!(parse_civitai_model_key("civitai:model:2151066/3129534"), None);
        assert_eq!(parse_civitai_model_key("civitai:images:5"), None);
        assert_eq!(parse_civitai_model_key("civitai:model:abc"), None);
        assert_eq!(parse_civitai_model_key("civitai:model:12:abc"), None);
        assert_eq!(parse_civitai_model_key(""), None);
    }

    #[test]
    fn parses_model_versions_and_timestamps() {
        let payload = json!({
            "modelVersions": [
                { "id": 10, "name": "v0.5", "baseModel": "Krea 2", "publishedAt": "2025-01-01T00:00:00.000Z" },
                { "id": 11, "name": "v1.0", "baseModel": "Krea 2", "publishedAt": "2025-02-01T12:30:00Z" },
                { "id": 11, "name": "dupe", "baseModel": "Krea 2" },
                { "name": "no id" },
                { "id": 12, "baseModel": "Krea 2", "publishedAt": "not a date" }
            ]
        });
        let versions = model_versions(&payload);
        assert_eq!(versions.len(), 3);
        assert_eq!(versions[0].name, "v0.5");
        assert_eq!(
            versions[0].published_ts,
            parse_published_ts("2025-01-01T00:00:00Z")
        );
        assert_eq!(versions[1].id, 11);
        assert_eq!(versions[2].id, 12);
        assert_eq!(versions[2].name, "");
        assert_eq!(versions[2].published_ts, None);

        assert!(parse_published_ts("2025-01-01").is_some());
        assert!(parse_published_ts("2025-01-01T10:00:00").is_some());
        assert!(parse_published_ts("").is_none());
        assert_eq!(normalize_base_model("  Krea   2 "), "krea 2");
    }

    #[test]
    fn reports_newer_versions_of_the_same_base_model() {
        let versions = vec![
            cand(10, "v0.5", "Krea 2", "2025-01-01T00:00:00Z"),
            cand(11, "v1.0", "Krea 2", "2025-02-01T00:00:00Z"),
            cand(12, "flux-v2", "Flux.1 D", "2025-03-01T00:00:00Z"),
            cand(9, "v0.4", "Krea 2", "2024-12-01T00:00:00Z"),
            cand(13, "v1.1", " krea   2 ", "2025-04-01T00:00:00Z"),
        ];
        let none = HashSet::new();
        let eval = evaluate_update(555, &versions, Some(10), "Krea 2", "2025-01-01T00:00:00Z", &none);
        assert_eq!(eval.status, "ok");
        assert_eq!(eval.current_version_id, Some(10));
        assert_eq!(eval.current_version_name, "v0.5");
        assert_eq!(eval.base_model, "Krea 2");
        let ids: Vec<i64> = eval.versions.iter().map(|v| v.id).collect();
        // newest first, same base model only, never the installed version
        assert_eq!(ids, vec![13, 11]);
        assert_eq!(
            eval.versions[0].url,
            "https://civitai.com/models/555?modelVersionId=13"
        );

        // installed is the newest Krea 2 version → nothing to report
        let eval = evaluate_update(555, &versions, Some(13), "Krea 2", "", &none);
        assert_eq!(eval.status, "up_to_date");
        assert!(eval.versions.is_empty());
        assert_eq!(eval.current_version_name, "v1.1");

        // shelf base model wins over the candidate's base model; a different
        // family (Flux) never matches even when it is newer
        let flux_only = vec![
            cand(10, "v0.5", "Krea 2", "2025-01-01T00:00:00Z"),
            cand(12, "flux-v2", "Flux.1 D", "2025-03-01T00:00:00Z"),
        ];
        let eval = evaluate_update(555, &flux_only, Some(10), "Krea 2", "", &none);
        assert_eq!(eval.status, "up_to_date");
    }

    #[test]
    fn legacy_versionless_keys_use_published_at_baseline() {
        let versions = vec![
            cand(10, "v0.5", "Krea 2", "2025-01-01T00:00:00Z"),
            cand(11, "v1.0", "Krea 2", "2025-02-01T00:00:00Z"),
        ];
        // row base model empty → borrowed from the version matching the timestamp
        let none = HashSet::new();
        let eval = evaluate_update(
            555,
            &versions,
            None,
            "",
            "2025-01-01T00:00:00Z",
            &none,
        );
        assert_eq!(eval.status, "ok");
        assert_eq!(eval.base_model, "Krea 2");
        assert_eq!(eval.current_version_id, Some(10));
        assert_eq!(eval.current_version_name, "v0.5");
        let ids: Vec<i64> = eval.versions.iter().map(|v| v.id).collect();
        assert_eq!(ids, vec![11]);

        // no baseline timestamp → undeterminable
        let eval = evaluate_update(555, &versions, None, "Krea 2", "", &none);
        assert_eq!(eval.status, "no_source");
        assert!(eval.versions.is_empty());

        // no base model anywhere → undeterminable
        let eval = evaluate_update(555, &versions, None, "", "not a date", &none);
        assert_eq!(eval.status, "no_source");
    }

    #[test]
    fn falls_back_to_version_ids_when_timestamps_are_missing() {
        let versions = vec![
            cand(10, "v0.5", "Krea 2", ""),
            cand(20, "v1.0", "Krea 2", ""),
            // older by timestamp even though its id is larger
            cand(30, "backport", "Krea 2", "2024-01-01T00:00:00Z"),
        ];
        let none = HashSet::new();
        let eval = evaluate_update(
            555,
            &versions,
            Some(10),
            "Krea 2",
            "2025-01-01T00:00:00Z",
            &none,
        );
        // id 20 has no timestamp → larger id wins; id 30 is older by timestamp
        assert_eq!(eval.status, "ok");
        let ids: Vec<i64> = eval.versions.iter().map(|v| v.id).collect();
        assert_eq!(ids, vec![20]);

        // no timestamps anywhere → larger id wins
        let timeless = vec![
            cand(10, "v0.5", "Krea 2", ""),
            cand(20, "v1.0", "Krea 2", ""),
        ];
        let eval = evaluate_update(555, &timeless, Some(10), "Krea 2", "", &none);
        assert_eq!(eval.status, "ok");
        let ids: Vec<i64> = eval.versions.iter().map(|v| v.id).collect();
        assert_eq!(ids, vec![20]);
    }

    #[test]
    fn missing_base_model_is_no_source() {
        let versions = vec![cand(10, "v0.5", "Krea 2", "2025-01-01T00:00:00Z")];
        let eval = evaluate_update(555, &versions, Some(99), "", "", &HashSet::new());
        assert_eq!(eval.status, "no_source");
        assert!(eval.versions.is_empty());
    }

    #[test]
    fn ignores_versions_already_present_in_the_shelf() {
        let versions = vec![
            cand(10, "v0.5", "Krea 2", "2025-01-01T00:00:00Z"),
            cand(11, "v1.0", "Krea 2", "2025-02-01T00:00:00Z"),
            cand(12, "v1.1", "Krea 2", "2025-03-01T00:00:00Z"),
        ];
        let mut shelf = HashSet::new();
        shelf.insert(11);
        let eval = evaluate_update(555, &versions, Some(10), "Krea 2", "", &shelf);
        assert_eq!(eval.status, "ok");
        assert_eq!(eval.current_version_name, "v0.5");
        let ids: Vec<i64> = eval.versions.iter().map(|v| v.id).collect();
        assert_eq!(ids, vec![12]);

        // once the only newer version is in the shelf, the old lora is current
        shelf.insert(12);
        let eval = evaluate_update(555, &versions, Some(10), "Krea 2", "", &shelf);
        assert_eq!(eval.status, "up_to_date");
        assert!(eval.versions.is_empty());
    }

    #[test]
    fn shelf_install_set_includes_pinned_and_legacy_versions() {
        let dir = temp_dir("updates-shelf-versions");
        let conn = store::open(&dir).unwrap();
        let insert = |id: &str, published: &str, key: &str| {
            conn.execute(
                "INSERT INTO loras(id, name, base_model, published_at, created_at, updated_at, source_key)
                 VALUES(?1, ?1, 'Krea 2', ?2, '2025-01-01', '2025-01-01', ?3)",
                rusqlite::params![id, published, key],
            )
            .unwrap();
        };
        insert("pinned", "2025-03-01T00:00:00Z", "civitai:model:555:12");
        insert("legacy", "2025-02-01T00:00:00Z", "civitai:model:555");
        insert("manual", "2025-01-01T00:00:00Z", "");
        let shelf = load_shelf_installed(&conn).unwrap();
        let versions = vec![
            cand(10, "v0.5", "Krea 2", "2025-01-01T00:00:00Z"),
            cand(11, "v1.0", "Krea 2", "2025-02-01T00:00:00Z"),
            cand(12, "v1.1", "Krea 2", "2025-03-01T00:00:00Z"),
        ];
        let installed = installed_versions_for_model(&shelf, 555, &versions);
        assert!(installed.contains(&11));
        assert!(installed.contains(&12));
        assert!(!installed.contains(&10));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reconciles_cached_results_when_a_version_is_added_to_shelf() {
        let dir = temp_dir("updates-reconcile");
        let conn = store::open(&dir).unwrap();
        let insert = |id: &str, key: &str| {
            conn.execute(
                "INSERT INTO loras(id, name, base_model, published_at, created_at, updated_at, source_key)
                 VALUES(?1, ?1, 'Krea 2', '2025-01-01T00:00:00Z', '2025-01-01', '2025-01-01', ?2)",
                rusqlite::params![id, key],
            )
            .unwrap();
        };
        insert("old", "civitai:model:555:10");
        let version = |id: i64| LoraUpdateVersion {
            id,
            name: format!("v{id}"),
            base_model: "Krea 2".to_string(),
            published_at: String::new(),
            url: format!("https://civitai.com/models/555?modelVersionId={id}"),
        };
        {
            let mut m = manager();
            m.results.clear();
            m.latest_ids.clear();
            m.updates_found = 0;
            m.up_to_date = 0;
            m.results.insert(
                "old".to_string(),
                LoraUpdateResult {
                    lora_id: "old".to_string(),
                    lora_name: "Old".to_string(),
                    model_id: 555,
                    current_version_id: Some(10),
                    current_version_name: "v10".to_string(),
                    base_model: "Krea 2".to_string(),
                    group_id: String::new(),
                    versions: vec![version(12), version(11)],
                    status: "ok".to_string(),
                    error: None,
                    checked_at: "2025-01-01T00:00:00Z".to_string(),
                },
            );
            m.latest_ids.insert("old".to_string());
            m.updates_found = 1;
        }

        // Adding v11 leaves only v12 as an available update.
        insert("new-11", "civitai:model:555:11");
        assert!(reconcile_shelf_inner(&dir));
        {
            let m = manager();
            let r = m.results.get("old").unwrap();
            assert_eq!(r.status, "ok");
            let ids: Vec<i64> = r.versions.iter().map(|v| v.id).collect();
            assert_eq!(ids, vec![12]);
            assert_eq!(m.updates_found, 1);
            assert_eq!(m.up_to_date, 0);
        }

        // Adding v12 too marks the old lora up to date and moves the counters.
        insert("new-12", "civitai:model:555:12");
        assert!(reconcile_shelf_inner(&dir));
        {
            let m = manager();
            let r = m.results.get("old").unwrap();
            assert_eq!(r.status, "up_to_date");
            assert!(r.versions.is_empty());
            assert_eq!(m.updates_found, 0);
            assert_eq!(m.up_to_date, 1);
        }
        assert!(!reconcile_shelf_inner(&dir));

        {
            let mut m = manager();
            m.results.clear();
            m.latest_ids.clear();
            m.updates_found = 0;
            m.up_to_date = 0;
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("promptshelf-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        store::open(&dir).unwrap();
        dir
    }

    #[test]
    fn selects_targets_by_shelf_group_and_lora() {
        let dir = temp_dir("updates-targets");
        let conn = store::open(&dir).unwrap();
        let home = store::default_lora_group_id(&conn).unwrap();
        conn.execute(
            "INSERT INTO lora_groups(id, name, is_default, sort, created_at) VALUES('g2', 'Styles', 0, 1, '2025-01-01')",
            [],
        )
        .unwrap();
        let insert = |id: &str, name: &str, group: Option<&str>, key: Option<&str>| {
            conn.execute(
                "INSERT INTO loras(id, name, base_model, published_at, created_at, updated_at, group_id, source_key)
                 VALUES(?1, ?2, 'Krea 2', '2025-01-01T00:00:00Z', '2025-01-01', '2025-01-01', ?3, ?4)",
                rusqlite::params![id, name, group, key],
            )
            .unwrap();
        };
        insert("a", "Alpha", None, Some("civitai:model:1:2"));
        insert("b", "Beta", Some("g2"), Some("civitai:model:1"));
        insert("c", "Gamma", Some("g2"), None);

        let all = load_targets(&dir, &LoraUpdatesCheckInput::default()).unwrap();
        assert_eq!(all.len(), 3);
        // legacy NULL group belongs to the default group
        let home_targets = load_targets(
            &dir,
            &LoraUpdatesCheckInput { group_id: Some(home.clone()), lora_id: None },
        )
        .unwrap();
        assert_eq!(home_targets.len(), 1);
        assert_eq!(home_targets[0].lora_id, "a");
        assert_eq!(home_targets[0].group_id, home);
        assert_eq!(home_targets[0].source_key, "civitai:model:1:2");
        assert_eq!(home_targets[0].published_at, "2025-01-01T00:00:00Z");

        let styles = load_targets(
            &dir,
            &LoraUpdatesCheckInput { group_id: Some("g2".into()), lora_id: None },
        )
        .unwrap();
        assert_eq!(styles.len(), 2);

        let one = load_targets(
            &dir,
            &LoraUpdatesCheckInput { group_id: None, lora_id: Some("c".into()) },
        )
        .unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].lora_name, "Gamma");
        assert_eq!(one[0].source_key, "");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
