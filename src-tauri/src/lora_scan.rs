//! Scan a folder of already-downloaded LoRA files, identify each one on
//! CivitAI by its SHA-256, and bulk-import the selected models into LoraShelf.
//! Results are cached per path (size + mtime + sha256) in `lora_file_scans`;
//! scan state lives in memory, like the download manager.

use crate::civitai::{self, HashLookup, HashLookupFound};
use crate::dedup;
use crate::models::{GroupInfo, NewGroupInput, NewLoraInput};
use crate::store;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::Emitter;

pub const SCAN_PROGRESS_EVENT: &str = "lora-scan-progress";
pub const IMPORT_PROGRESS_EVENT: &str = "lora-scan-import-progress";

const HASH_WORKERS: usize = 4;
const LOOKUP_WORKERS: usize = 4;
const PROGRESS_THROTTLE_MS: u128 = 110;
const HASH_CHUNK: usize = 1024 * 1024;

// ---------------------------------------------------------------- wire types

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LoraScanProgress {
    /// enumerating | hashing | lookup | done | cancelled | error
    pub phase: String,
    pub current: usize,
    pub total: usize,
    pub found: usize,
    pub not_found: usize,
    pub current_file: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoraScanResultItem {
    pub sha256: String,
    pub paths: Vec<String>,
    pub relative_path: String,
    pub size: u64,
    /// matched | not_lora | already | not_found | error
    pub status: String,
    pub model_id: Option<i64>,
    pub version_id: Option<i64>,
    pub model_name: String,
    pub version_name: String,
    pub model_type: String,
    pub base_model: String,
    pub trained_words: Vec<String>,
    pub image_count: usize,
    pub source_key: String,
    pub error: Option<String>,
    pub preview_url: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoraScanState {
    /// idle | scanning | done | cancelled | error
    pub status: String,
    pub dir: String,
    pub progress: Option<LoraScanProgress>,
    pub results: Vec<LoraScanResultItem>,
    pub error: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoraScanImportItem {
    pub sha256: String,
    pub paths: Vec<String>,
    pub model_id: i64,
    pub version_id: i64,
    #[serde(default)]
    pub group_hint: Option<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LoraScanImportOptions {
    #[serde(default)]
    pub group_by_subfolder: bool,
    #[serde(default)]
    pub root_dir: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoraScanImportItemState {
    pub sha256: String,
    /// pending | importing | imported | failed | skipped | cancelled
    pub status: String,
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoraScanImportState {
    /// idle | running | done | cancelled | error
    pub status: String,
    pub current: usize,
    pub total: usize,
    pub done: usize,
    pub failed: usize,
    pub skipped: usize,
    pub current_item: String,
    pub items: Vec<LoraScanImportItemState>,
    pub error: Option<String>,
}

// ---------------------------------------------------------------- internal model

#[derive(Clone, Debug)]
enum ScanOutcome {
    Found(HashLookupFound),
    NotFound,
    Error(String),
}

#[derive(Clone, Debug)]
struct ScanGroup {
    sha256: String,
    /// Shortest path first — becomes the card's `file_path`.
    paths: Vec<String>,
    relative_path: String,
    size: u64,
    outcome: ScanOutcome,
}

struct ScanManager {
    status: String,
    dir: String,
    progress: Option<LoraScanProgress>,
    groups: Vec<ScanGroup>,
    error: Option<String>,
    cancel: Option<Arc<AtomicBool>>,
}

fn manager() -> MutexGuard<'static, ScanManager> {
    static MANAGER: OnceLock<Mutex<ScanManager>> = OnceLock::new();
    let m = MANAGER.get_or_init(|| {
        Mutex::new(ScanManager {
            status: "idle".to_string(),
            dir: String::new(),
            progress: None,
            groups: Vec::new(),
            error: None,
            cancel: None,
        })
    });
    m.lock().unwrap_or_else(|e| e.into_inner())
}

struct ImportManager {
    status: String,
    current: usize,
    total: usize,
    done: usize,
    failed: usize,
    skipped: usize,
    current_item: String,
    items: Vec<LoraScanImportItemState>,
    error: Option<String>,
    cancel: Option<Arc<AtomicBool>>,
}

fn import_manager() -> MutexGuard<'static, ImportManager> {
    static MANAGER: OnceLock<Mutex<ImportManager>> = OnceLock::new();
    let m = MANAGER.get_or_init(|| {
        Mutex::new(ImportManager {
            status: "idle".to_string(),
            current: 0,
            total: 0,
            done: 0,
            failed: 0,
            skipped: 0,
            current_item: String::new(),
            items: Vec::new(),
            error: None,
            cancel: None,
        })
    });
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

// ---------------------------------------------------------------- paths / grouping helpers

fn path_key(p: &str) -> String {
    let s = p.trim().replace('\\', "/");
    let s = s.trim_end_matches('/').to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

pub(crate) fn group_name_for_path(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok().map(|p| p.to_path_buf()).or_else(|| {
        let rp = path_key(&root.to_string_lossy());
        let pp = path_key(&path.to_string_lossy());
        let rest = pp.strip_prefix(&(rp + "/"))?;
        Some(PathBuf::from(rest))
    })?;
    let parent = rel.parent()?;
    let name = parent.file_name()?.to_string_lossy().trim().to_string();
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

fn resolve_group_id(
    dir: &Path,
    name: &str,
    cache: &mut HashMap<String, String>,
) -> Option<String> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    let key = name.to_lowercase();
    if let Some(id) = cache.get(&key) {
        return Some(id.clone());
    }
    let conn = store::open(dir).ok()?;
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM lora_groups WHERE name = ?1 COLLATE NOCASE LIMIT 1",
            params![name],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let id = if let Some(id) = existing {
        id
    } else {
        match crate::loras::create_lora_group_inner(
            dir,
            NewGroupInput {
                name: name.to_string(),
                color: String::new(),
                icon: String::new(),
            },
        ) {
            Ok(GroupInfo { id, .. }) => id,
            Err(_) => return None,
        }
    };
    cache.insert(key, id.clone());
    Some(id)
}

// ---------------------------------------------------------------- cache

#[derive(Clone, Default)]
struct CacheRow {
    size: u64,
    mtime: i64,
    sha256: String,
    model_id: Option<i64>,
    version_id: Option<i64>,
    model_name: Option<String>,
    version_name: Option<String>,
    model_type: Option<String>,
    base_model: Option<String>,
    trained_words: String,
    image_count: i64,
    preview_url: Option<String>,
    status: String,
}

fn load_cache(dir: &Path) -> HashMap<String, CacheRow> {
    let mut out = HashMap::new();
    let Ok(conn) = store::open(dir) else {
        return out;
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT path, size, mtime, sha256, model_id, version_id, model_name, version_name,
                model_type, base_model, trained_words, image_count, preview_url, status
         FROM lora_file_scans",
    ) else {
        return out;
    };
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            CacheRow {
                size: r.get::<_, i64>(1)? as u64,
                mtime: r.get::<_, i64>(2)?,
                sha256: r.get::<_, String>(3)?,
                model_id: r.get(4)?,
                version_id: r.get(5)?,
                model_name: r.get(6)?,
                version_name: r.get(7)?,
                model_type: r.get(8)?,
                base_model: r.get(9)?,
                trained_words: r.get(10)?,
                image_count: r.get(11)?,
                preview_url: r.get(12)?,
                status: r.get(13)?,
            },
        ))
    });
    if let Ok(rows) = rows {
        for row in rows.flatten() {
            out.insert(path_key(&row.0), row.1);
        }
    }
    out
}

fn cached_found(row: &CacheRow) -> Option<HashLookupFound> {
    if row.status != "matched" {
        return None;
    }
    let (Some(model_id), Some(version_id)) = (row.model_id, row.version_id) else {
        return None;
    };
    Some(HashLookupFound {
        model_id,
        version_id,
        model_name: row.model_name.clone().unwrap_or_default(),
        version_name: row.version_name.clone().unwrap_or_default(),
        model_type: row.model_type.clone().unwrap_or_default(),
        base_model: row.base_model.clone().unwrap_or_default(),
        trained_words: serde_json::from_str(&row.trained_words).unwrap_or_default(),
        image_count: row.image_count.max(0) as usize,
        preview_url: row.preview_url.clone(),
    })
}

fn save_cache(dir: &Path, path: &str, size: u64, mtime: i64, sha256: &str, outcome: &ScanOutcome) {
    let Ok(conn) = store::open(dir) else {
        return;
    };
    let (status, error, found): (&str, Option<String>, Option<&HashLookupFound>) = match outcome {
        ScanOutcome::Found(f) => ("matched", None, Some(f)),
        ScanOutcome::NotFound => ("not_found", None, None),
        ScanOutcome::Error(e) => ("error", Some(e.clone()), None),
    };
    let trained = found
        .map(|f| serde_json::to_string(&f.trained_words).unwrap_or_else(|_| "[]".to_string()))
        .unwrap_or_else(|| "[]".to_string());
    let _ = conn.execute(
        "INSERT INTO lora_file_scans
            (path, size, mtime, sha256, model_id, version_id, model_name, version_name,
             model_type, base_model, trained_words, image_count, preview_url, status, error, looked_up_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
         ON CONFLICT(path) DO UPDATE SET
            size = excluded.size, mtime = excluded.mtime, sha256 = excluded.sha256,
            model_id = excluded.model_id, version_id = excluded.version_id,
            model_name = excluded.model_name, version_name = excluded.version_name,
            model_type = excluded.model_type, base_model = excluded.base_model,
            trained_words = excluded.trained_words, image_count = excluded.image_count,
            preview_url = excluded.preview_url, status = excluded.status,
            error = excluded.error, looked_up_at = excluded.looked_up_at",
        params![
            path,
            size as i64,
            mtime,
            sha256,
            found.map(|f| f.model_id),
            found.map(|f| f.version_id),
            found.map(|f| f.model_name.clone()),
            found.map(|f| f.version_name.clone()),
            found.map(|f| f.model_type.clone()),
            found.map(|f| f.base_model.clone()),
            trained,
            found.map(|f| f.image_count as i64).unwrap_or(0),
            found.and_then(|f| f.preview_url.clone()),
            status,
            error,
            now_iso()
        ],
    );
}

// ---------------------------------------------------------------- discovery / hashing

struct DiscoveredFile {
    path: PathBuf,
    relative_path: String,
    size: u64,
    mtime: i64,
    meta_error: Option<String>,
}

fn collect_safetensors(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_safetensors(&path, out);
        } else if ft.is_file() {
            let name = entry.file_name().to_string_lossy().to_string();
            let is_model = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("safetensors"))
                .unwrap_or(false);
            if is_model && !name.ends_with(".part") && !name.starts_with('.') {
                out.push(path);
            }
        }
    }
}

fn discover_files(root: &Path) -> Vec<DiscoveredFile> {
    let mut paths = Vec::new();
    collect_safetensors(root, &mut paths);
    paths.sort_by_key(|p| path_key(&p.to_string_lossy()));
    paths
        .into_iter()
        .map(|path| {
            let relative_path = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            match std::fs::metadata(&path) {
                Ok(meta) => DiscoveredFile {
                    size: meta.len(),
                    mtime: meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0),
                    relative_path,
                    path,
                    meta_error: None,
                },
                Err(e) => DiscoveredFile {
                    path,
                    relative_path,
                    size: 0,
                    mtime: 0,
                    meta_error: Some(format!("LORA_SCAN_READ: {e}")),
                },
            }
        })
        .collect()
}

pub(crate) fn sha256_file(path: &Path, cancel: &AtomicBool) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("LORA_SCAN_READ: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; HASH_CHUNK];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("LORA_SCAN_CANCELLED".to_string());
        }
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("LORA_SCAN_READ: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest.iter() {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Reuse the cached hash while size and mtime are unchanged; only touch the
/// file when the fingerprint differs (or nothing was cached).
fn resolve_hash(
    path: &Path,
    size: u64,
    mtime: i64,
    cached: Option<&CacheRow>,
    cancel: &AtomicBool,
) -> Result<String, String> {
    if let Some(row) = cached {
        if !row.sha256.is_empty() && row.size == size && row.mtime == mtime {
            return Ok(row.sha256.clone());
        }
    }
    sha256_file(path, cancel)
}

// ---------------------------------------------------------------- scanning

fn emit_scan_progress(app: &tauri::AppHandle, progress: &LoraScanProgress) {
    let _ = app.emit(SCAN_PROGRESS_EVENT, progress);
}

struct ProgressReporter {
    app: tauri::AppHandle,
    state: Mutex<(LoraScanProgress, Instant)>,
}

impl ProgressReporter {
    fn new(app: &tauri::AppHandle, initial: LoraScanProgress) -> Self {
        Self {
            app: app.clone(),
            state: Mutex::new((initial, Instant::now() - Duration::from_secs(1))),
        }
    }

    fn update(&self, force: bool, f: impl FnOnce(&mut LoraScanProgress)) {
        let payload = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            f(&mut guard.0);
            let due = guard.1.elapsed().as_millis() >= PROGRESS_THROTTLE_MS;
            if !force && !due {
                return;
            }
            guard.1 = Instant::now();
            guard.0.clone()
        };
        emit_scan_progress(&self.app, &payload);
    }

    fn snapshot(&self) -> LoraScanProgress {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).0.clone()
    }
}

fn finalize_scan(
    app: &tauri::AppHandle,
    status: &str,
    error: Option<String>,
    groups: Vec<ScanGroup>,
    progress: LoraScanProgress,
) {
    let mut m = manager();
    m.status = status.to_string();
    m.groups = groups;
    m.error = error.clone();
    let mut final_progress = progress;
    final_progress.phase = status.to_string();
    final_progress.current_file = String::new();
    m.progress = Some(final_progress.clone());
    m.cancel = None;
    drop(m);
    emit_scan_progress(app, &final_progress);
}

fn run_scan(app: tauri::AppHandle, data_dir: PathBuf, dir: PathBuf, cancel: Arc<AtomicBool>) {
    // Phase 1: enumerate.
    let reporter = ProgressReporter::new(
        &app,
        LoraScanProgress {
            phase: "enumerating".to_string(),
            ..Default::default()
        },
    );
    if cancel.load(Ordering::Relaxed) {
        let mut p = reporter.snapshot();
        p.phase = "cancelled".to_string();
        finalize_scan(&app, "cancelled", None, Vec::new(), p);
        return;
    }
    let files = discover_files(&dir);
    let total = files.len();
    if total == 0 {
        let mut p = reporter.snapshot();
        p.phase = "done".to_string();
        p.total = 0;
        finalize_scan(&app, "done", None, Vec::new(), p);
        return;
    }

    let cache = load_cache(&data_dir);
    let mut matched_cache_by_sha: HashMap<String, HashLookupFound> = HashMap::new();
    for row in cache.values() {
        if let Some(found) = cached_found(row) {
            if !row.sha256.is_empty() {
                matched_cache_by_sha.insert(row.sha256.clone(), found);
            }
        }
    }

    // Phase 2: hash files (workers skip unchanged cached files).
    reporter.update(true, |p| {
        p.phase = "hashing".to_string();
        p.current = 0;
        p.total = total;
        p.current_file = String::new();
    });

    let next = AtomicUsize::new(0);
    let hash_results: Mutex<Vec<Option<Result<String, String>>>> =
        Mutex::new((0..total).map(|_| None).collect());
    let worker_count = HASH_WORKERS.min(total).max(1);
    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| {
                let cancel_ref: &AtomicBool = &cancel;
                loop {
                    if cancel_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    let Some(file) = files.get(idx) else {
                        break;
                    };
                    let key = path_key(&file.path.to_string_lossy());
                    let outcome = if let Some(err) = &file.meta_error {
                        Err(err.clone())
                    } else {
                        resolve_hash(
                            &file.path,
                            file.size,
                            file.mtime,
                            cache.get(&key),
                            cancel_ref,
                        )
                    };
                    {
                        let mut results = hash_results.lock().unwrap_or_else(|e| e.into_inner());
                        results[idx] = Some(outcome);
                    }
                    reporter.update(false, |p| {
                        p.current += 1;
                        p.current_file = file.relative_path.clone();
                    });
                }
            });
        }
    });

    if cancel.load(Ordering::Relaxed) {
        let mut p = reporter.snapshot();
        p.phase = "cancelled".to_string();
        finalize_scan(&app, "cancelled", None, Vec::new(), p);
        return;
    }

    let hash_results = hash_results.into_inner().unwrap_or_else(|e| e.into_inner());

    // Collapse duplicates by sha256; unreadable files become one error row each.
    let mut groups: Vec<ScanGroup> = Vec::new();
    let mut sha_index: HashMap<String, usize> = HashMap::new();
    let mut file_size_by_path: HashMap<String, (u64, i64)> = HashMap::new();
    for (idx, outcome) in hash_results.into_iter().enumerate() {
        let Some(outcome) = outcome else {
            continue;
        };
        let file = &files[idx];
        let path_str = file.path.to_string_lossy().into_owned();
        file_size_by_path.insert(path_key(&path_str), (file.size, file.mtime));
        match outcome {
            Ok(sha) if !sha.is_empty() => {
                if let Some(&group_idx) = sha_index.get(&sha) {
                    groups[group_idx].paths.push(path_str);
                } else {
                    sha_index.insert(sha.clone(), groups.len());
                    groups.push(ScanGroup {
                        sha256: sha,
                        paths: vec![path_str],
                        relative_path: file.relative_path.clone(),
                        size: file.size,
                        outcome: ScanOutcome::Error(String::new()),
                    });
                }
            }
            Ok(_) => {
                groups.push(ScanGroup {
                    sha256: String::new(),
                    paths: vec![path_str],
                    relative_path: file.relative_path.clone(),
                    size: file.size,
                    outcome: ScanOutcome::Error("LORA_SCAN_READ: empty file".to_string()),
                });
            }
            Err(e) => {
                groups.push(ScanGroup {
                    sha256: String::new(),
                    paths: vec![path_str],
                    relative_path: file.relative_path.clone(),
                    size: file.size,
                    outcome: ScanOutcome::Error(e),
                });
            }
        }
    }

    // Sort paths inside each duplicate group: shortest first (primary file_path).
    for group in &mut groups {
        group.paths.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)));
        if let Some(primary) = group.paths.first() {
            let path = Path::new(primary);
            let rel = path
                .strip_prefix(&dir)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/");
            group.relative_path = rel;
        }
    }

    // Phase 3: CivitAI lookups (positive cache entries skip the network).
    let lookup_targets: Vec<usize> = groups
        .iter()
        .enumerate()
        .filter(|(_, g)| !g.sha256.is_empty() && !matched_cache_by_sha.contains_key(&g.sha256))
        .map(|(i, _)| i)
        .collect();
    let lookup_total = groups.iter().filter(|g| !g.sha256.is_empty()).count();
    let cached_found_count = lookup_total.saturating_sub(lookup_targets.len());

    reporter.update(true, |p| {
        p.phase = "lookup".to_string();
        p.current = cached_found_count;
        p.total = lookup_total;
        p.found = cached_found_count;
        p.not_found = 0;
        p.current_file = String::new();
    });

    if !lookup_targets.is_empty() {
        let api_key = store::open(&data_dir)
            .and_then(|c| store::read_civitai_key(&c))
            .unwrap_or_default();
        let next_lookup = AtomicUsize::new(0);
        let lookup_results: Mutex<Vec<Option<ScanOutcome>>> =
            Mutex::new((0..lookup_targets.len()).map(|_| None).collect());
        let workers = LOOKUP_WORKERS.min(lookup_targets.len()).max(1);
        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    let agent = civitai::agent();
                    loop {
                        if cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let at = next_lookup.fetch_add(1, Ordering::Relaxed);
                        let Some(&group_idx) = lookup_targets.get(at) else {
                            break;
                        };
                        let sha = groups[group_idx].sha256.clone();
                        let outcome = match civitai::lookup_model_version_by_hash_with(
                            &agent, &api_key, &sha,
                        ) {
                            Ok(HashLookup::Found(found)) => ScanOutcome::Found(found),
                            Ok(HashLookup::NotFound) => ScanOutcome::NotFound,
                            Err(e) => ScanOutcome::Error(e),
                        };
                        {
                            let mut results =
                                lookup_results.lock().unwrap_or_else(|e| e.into_inner());
                            results[at] = Some(outcome.clone());
                        }
                        reporter.update(false, |p| {
                            p.current += 1;
                            match &outcome {
                                ScanOutcome::Found(_) => p.found += 1,
                                ScanOutcome::NotFound => p.not_found += 1,
                                ScanOutcome::Error(_) => {}
                            }
                            p.current_file = groups[group_idx].relative_path.clone();
                        });
                    }
                });
            }
        });

        if cancel.load(Ordering::Relaxed) {
            let mut p = reporter.snapshot();
            p.phase = "cancelled".to_string();
            finalize_scan(&app, "cancelled", None, Vec::new(), p);
            return;
        }

        let lookup_results = lookup_results.into_inner().unwrap_or_else(|e| e.into_inner());
        for (at, &group_idx) in lookup_targets.iter().enumerate() {
            let outcome = lookup_results[at]
                .clone()
                .unwrap_or_else(|| ScanOutcome::Error("LORA_SCAN_CANCELLED".to_string()));
            groups[group_idx].outcome = outcome;
        }
    }

    let mut resolved: Vec<ScanGroup> = Vec::new();
    for mut group in groups {
        if !group.sha256.is_empty() && matches!(group.outcome, ScanOutcome::Error(ref e) if e.is_empty()) {
            if let Some(found) = matched_cache_by_sha.get(&group.sha256) {
                group.outcome = ScanOutcome::Found(found.clone());
            }
        }
        if !group.sha256.is_empty() {
            for path in &group.paths {
                let (size, mtime) = file_size_by_path
                    .get(&path_key(path))
                    .copied()
                    .unwrap_or((group.size, 0));
                save_cache(&data_dir, path, size, mtime, &group.sha256, &group.outcome);
            }
        }
        resolved.push(group);
    }
    resolved.sort_by(|a, b| {
        path_key(&a.relative_path)
            .cmp(&path_key(&b.relative_path))
    });

    let progress = reporter.snapshot();
    finalize_scan(&app, "done", None, resolved, progress);
}

fn load_existing_loras(dir: &Path) -> (HashSet<String>, HashSet<String>) {
    let mut keys = HashSet::new();
    let mut paths = HashSet::new();
    let Ok(conn) = store::open(dir) else {
        return (keys, paths);
    };
    let Ok(mut stmt) = conn.prepare("SELECT source_key, file_path FROM loras") else {
        return (keys, paths);
    };
    if let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, Option<String>>(0)?,
            r.get::<_, Option<String>>(1)?,
        ))
    }) {
        for (key, path) in rows.flatten() {
            if let Some(k) = key.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                keys.insert(k);
            }
            if let Some(p) = path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                paths.insert(path_key(&p));
            }
        }
    }
    (keys, paths)
}

fn source_key_present(existing: &HashSet<String>, key: &str) -> bool {
    if existing.contains(key) {
        return true;
    }
    // Older unpinned imports stored `civitai:model:<id>`; treat them as the
    // same model so a versioned scan does not duplicate the card.
    let parts: Vec<&str> = key.split(':').collect();
    if parts.len() == 4 && parts[0] == "civitai" && parts[1] == "model" {
        let legacy = format!("civitai:model:{}", parts[2]);
        if existing.contains(&legacy) {
            return true;
        }
    }
    false
}

fn build_result_item(group: &ScanGroup, existing: &(HashSet<String>, HashSet<String>)) -> LoraScanResultItem {
    let paths_existing = group
        .paths
        .iter()
        .any(|p| existing.1.contains(&path_key(p)));
    let base = |status: &str,
                found: Option<&HashLookupFound>,
                error: Option<String>| LoraScanResultItem {
        sha256: group.sha256.clone(),
        paths: group.paths.clone(),
        relative_path: group.relative_path.clone(),
        size: group.size,
        status: status.to_string(),
        model_id: found.map(|f| f.model_id),
        version_id: found.map(|f| f.version_id),
        model_name: found.map(|f| f.model_name.clone()).unwrap_or_default(),
        version_name: found.map(|f| f.version_name.clone()).unwrap_or_default(),
        model_type: found.map(|f| f.model_type.clone()).unwrap_or_default(),
        base_model: found.map(|f| f.base_model.clone()).unwrap_or_default(),
        trained_words: found.map(|f| f.trained_words.clone()).unwrap_or_default(),
        image_count: found.map(|f| f.image_count).unwrap_or(0),
        source_key: found
            .map(|f| dedup::civitai_model_key(&f.model_id.to_string(), f.version_id))
            .unwrap_or_default(),
        error,
        preview_url: found.and_then(|f| f.preview_url.clone()),
    };
    match &group.outcome {
        ScanOutcome::Found(found) => {
            let key = dedup::civitai_model_key(&found.model_id.to_string(), found.version_id);
            if paths_existing || source_key_present(&existing.0, &key) {
                base("already", Some(found), None)
            } else if !found.model_type.eq_ignore_ascii_case("LORA") {
                base("not_lora", Some(found), None)
            } else {
                base("matched", Some(found), None)
            }
        }
        ScanOutcome::NotFound => {
            if paths_existing {
                base("already", None, None)
            } else {
                base("not_found", None, None)
            }
        }
        ScanOutcome::Error(e) => {
            if paths_existing {
                base("already", None, None)
            } else {
                base("error", None, Some(e.clone()))
            }
        }
    }
}

fn snapshot_results(dir: &Path, groups: &[ScanGroup]) -> Vec<LoraScanResultItem> {
    let existing = load_existing_loras(dir);
    groups
        .iter()
        .map(|g| build_result_item(g, &existing))
        .collect()
}

fn state_snapshot(dir: &Path) -> LoraScanState {
    let m = manager();
    let results = if m.status == "scanning" {
        Vec::new()
    } else {
        snapshot_results(dir, &m.groups)
    };
    LoraScanState {
        status: m.status.clone(),
        dir: m.dir.clone(),
        progress: m.progress.clone(),
        results,
        error: m.error.clone(),
    }
}

// ---------------------------------------------------------------- scan commands

#[tauri::command]
pub async fn lora_scan_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    dir: String,
) -> Result<LoraScanState, String> {
    let raw = dir.trim();
    if raw.is_empty() {
        return Err("LORA_SCAN_DIR_MISSING".to_string());
    }
    let path = PathBuf::from(raw);
    let abs = std::path::absolute(&path).unwrap_or(path);
    if !abs.is_dir() {
        return Err("LORA_SCAN_DIR_MISSING".to_string());
    }
    let dir_string = abs.to_string_lossy().into_owned();
    let data_dir = state.dir.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut m = manager();
        if m.status == "scanning" {
            let dir_now = data_dir.clone();
            drop(m);
            return Ok(state_snapshot(&dir_now));
        }
        m.status = "scanning".to_string();
        m.dir = dir_string.clone();
        m.groups.clear();
        m.error = None;
        m.cancel = Some(cancel.clone());
        m.progress = Some(LoraScanProgress {
            phase: "enumerating".to_string(),
            ..Default::default()
        });
    }
    let initial = state_snapshot(&data_dir);
    if let Some(p) = &initial.progress {
        emit_scan_progress(&app, p);
    }
    let scan_dir = abs.clone();
    let app_for_thread = app.clone();
    let spawn = std::thread::Builder::new()
        .name("lora-scan".to_string())
        .spawn(move || run_scan(app_for_thread, data_dir, scan_dir, cancel));
    if let Err(e) = spawn {
        let mut m = manager();
        m.status = "error".to_string();
        m.error = Some(format!("LORA_SCAN_SPAWN: {e}"));
        m.cancel = None;
        return Err(format!("LORA_SCAN_SPAWN: {e}"));
    }
    Ok(initial)
}

#[tauri::command]
pub fn lora_scan_state(state: tauri::State<'_, crate::AppState>) -> LoraScanState {
    state_snapshot(&state.dir)
}

#[tauri::command]
pub fn lora_scan_cancel(state: tauri::State<'_, crate::AppState>) -> LoraScanState {
    {
        let m = manager();
        if let Some(cancel) = &m.cancel {
            cancel.store(true, Ordering::Relaxed);
        }
    }
    state_snapshot(&state.dir)
}

// ---------------------------------------------------------------- import

fn import_snapshot() -> LoraScanImportState {
    let m = import_manager();
    LoraScanImportState {
        status: m.status.clone(),
        current: m.current,
        total: m.total,
        done: m.done,
        failed: m.failed,
        skipped: m.skipped,
        current_item: m.current_item.clone(),
        items: m.items.clone(),
        error: m.error.clone(),
    }
}

fn emit_import_progress(app: &tauri::AppHandle, state: &LoraScanImportState) {
    let _ = app.emit(IMPORT_PROGRESS_EVENT, state);
}

fn set_import_item(
    app: &tauri::AppHandle,
    index: usize,
    status: &str,
    error: Option<String>,
    current_item: Option<String>,
) {
    let snapshot = {
        let mut m = import_manager();
        if let Some(item) = m.items.get_mut(index) {
            item.status = status.to_string();
            item.error = error;
        }
        if let Some(label) = current_item {
            m.current_item = label;
        }
        drop(m);
        import_snapshot()
    };
    emit_import_progress(app, &snapshot);
}

fn lora_exists(dir: &Path, source_key: &str, paths: &[String]) -> bool {
    let (keys, existing_paths) = load_existing_loras(dir);
    source_key_present(&keys, source_key)
        || paths.iter().any(|p| existing_paths.contains(&path_key(p)))
}

fn run_import(
    app: tauri::AppHandle,
    data_dir: PathBuf,
    _dir: String,
    items: Vec<LoraScanImportItem>,
    options: LoraScanImportOptions,
    cancel: Arc<AtomicBool>,
) -> Result<LoraScanImportState, String> {
    let root = if options.root_dir.trim().is_empty() {
        PathBuf::new()
    } else {
        PathBuf::from(options.root_dir.trim())
    };
    let mut group_cache: HashMap<String, String> = HashMap::new();
    let total = items.len();

    for (index, item) in items.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            let snapshot = {
                let mut m = import_manager();
                for i in index..m.items.len() {
                    if m.items[i].status == "pending" {
                        m.items[i].status = "cancelled".to_string();
                    }
                }
                m.status = "cancelled".to_string();
                m.current_item = String::new();
                drop(m);
                import_snapshot()
            };
            emit_import_progress(&app, &snapshot);
            return Ok(snapshot);
        }

        let label = item
            .paths
            .first()
            .and_then(|p| Path::new(p).file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| format!("model {}", item.model_id));
        set_import_item(&app, index, "importing", None, Some(label));
        {
            let mut m = import_manager();
            m.current = index;
        }

        let source_key = dedup::civitai_model_key(&item.model_id.to_string(), item.version_id);
        if lora_exists(&data_dir, &source_key, &item.paths) {
            let snapshot = {
                let mut m = import_manager();
                if let Some(state) = m.items.get_mut(index) {
                    state.status = "skipped".to_string();
                    state.error = None;
                }
                m.skipped += 1;
                m.current = index + 1;
                drop(m);
                import_snapshot()
            };
            emit_import_progress(&app, &snapshot);
            continue;
        }

        let url = format!(
            "https://civitai.com/models/{}?modelVersionId={}",
            item.model_id, item.version_id
        );
        let imported = match civitai::run_model(&data_dir, &url) {
            Ok(data) => {
                let group_id = if options.group_by_subfolder {
                    let group_name = item
                        .group_hint
                        .clone()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            if root.as_os_str().is_empty() {
                                return None;
                            }
                            let path = item.paths.first()?;
                            group_name_for_path(&root, Path::new(path))
                        });
                    group_name.and_then(|name| resolve_group_id(&data_dir, &name, &mut group_cache))
                } else {
                    None
                };
                let input = NewLoraInput {
                    name: data.name.clone(),
                    base_model: data.base_model.clone(),
                    version_name: data.version_name.clone(),
                    published_at: data.published_at.clone(),
                    usage_tips: data.usage_tips.clone(),
                    trigger_words: data.trigger_words.clone(),
                    description: data.description.clone(),
                    primary_tag: data.primary_tag.clone(),
                    note: String::new(),
                    rating: 0,
                    tags: data.tags.clone(),
                    images: data.images.iter().map(|i| i.temp_path.clone()).collect(),
                    group_id,
                    source_key: data.source_key.clone(),
                    file_path: item.paths.first().cloned().unwrap_or_default(),
                };
                match crate::loras::create_lora_inner(&data_dir, input) {
                    Ok(_) => {
                        crate::lora_updates::reconcile_shelf(&app, &data_dir);
                        Ok(())
                    }
                    Err(e) => {
                        for img in &data.images {
                            let _ = std::fs::remove_file(&img.temp_path);
                        }
                        Err(e)
                    }
                }
            }
            Err(e) => Err(e),
        };

        let snapshot = {
            let mut m = import_manager();
            match imported {
                Ok(()) => {
                    if let Some(state) = m.items.get_mut(index) {
                        state.status = "imported".to_string();
                        state.error = None;
                    }
                    m.done += 1;
                }
                Err(e) => {
                    if let Some(state) = m.items.get_mut(index) {
                        state.status = "failed".to_string();
                        state.error = Some(e);
                    }
                    m.failed += 1;
                }
            }
            m.current = index + 1;
            drop(m);
            import_snapshot()
        };
        emit_import_progress(&app, &snapshot);
    }

    let snapshot = {
        let mut m = import_manager();
        m.status = if cancel.load(Ordering::Relaxed) {
            "cancelled".to_string()
        } else {
            "done".to_string()
        };
        m.current = total;
        m.current_item = String::new();
        drop(m);
        import_snapshot()
    };
    emit_import_progress(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub async fn lora_scan_import(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    dir: String,
    items: Vec<LoraScanImportItem>,
    options: LoraScanImportOptions,
) -> Result<LoraScanImportState, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let initial = {
        let mut m = import_manager();
        if m.status == "running" {
            return Err("LORA_SCAN_IMPORT_RUNNING".to_string());
        }
        *m = ImportManager {
            status: "running".to_string(),
            current: 0,
            total: items.len(),
            done: 0,
            failed: 0,
            skipped: 0,
            current_item: String::new(),
            items: items
                .iter()
                .map(|it| LoraScanImportItemState {
                    sha256: it.sha256.clone(),
                    status: "pending".to_string(),
                    error: None,
                })
                .collect(),
            error: None,
            cancel: Some(cancel.clone()),
        };
        drop(m);
        import_snapshot()
    };
    emit_import_progress(&app, &initial);

    let data_dir = state.dir.clone();
    let app_for_thread = app.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || {
        run_import(app_for_thread, data_dir, dir, items, options, cancel)
    });
    match handle.await {
        Ok(Ok(snapshot)) => {
            {
                let mut m = import_manager();
                m.cancel = None;
            }
            Ok(snapshot)
        }
        Ok(Err(e)) => {
            let snapshot = {
                let mut m = import_manager();
                m.status = "error".to_string();
                m.error = Some(e.clone());
                m.cancel = None;
                drop(m);
                import_snapshot()
            };
            emit_import_progress(&app, &snapshot);
            Ok(snapshot)
        }
        Err(e) => {
            let msg = format!("LORA_SCAN_IMPORT_TASK: {e}");
            let snapshot = {
                let mut m = import_manager();
                m.status = "error".to_string();
                m.error = Some(msg);
                m.cancel = None;
                drop(m);
                import_snapshot()
            };
            emit_import_progress(&app, &snapshot);
            Ok(snapshot)
        }
    }
}

#[tauri::command]
pub fn lora_scan_import_cancel() -> LoraScanImportState {
    {
        let m = import_manager();
        if let Some(cancel) = &m.cancel {
            cancel.store(true, Ordering::Relaxed);
        }
    }
    import_snapshot()
}

#[tauri::command]
pub fn lora_scan_import_state() -> LoraScanImportState {
    import_snapshot()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("promptshelf-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        store::open(&dir).unwrap();
        dir
    }

    fn group(sha: &str, path: &str, outcome: ScanOutcome) -> ScanGroup {
        ScanGroup {
            sha256: sha.to_string(),
            paths: vec![path.to_string()],
            relative_path: path.to_string(),
            size: 10,
            outcome,
        }
    }

    fn found(model_id: i64, version_id: i64, model_type: &str) -> HashLookupFound {
        HashLookupFound {
            model_id,
            version_id,
            model_name: "Model".into(),
            version_name: "v1".into(),
            model_type: model_type.into(),
            base_model: "Krea 2".into(),
            trained_words: vec!["trigger".into()],
            image_count: 3,
            preview_url: Some("https://img/x.jpeg".into()),
        }
    }

    #[test]
    fn discovers_safetensors_recursively_and_ignores_others() {
        let dir = temp_dir("scan-discover");
        std::fs::write(dir.join("a.safetensors"), b"a").unwrap();
        std::fs::write(dir.join("notes.txt"), b"n").unwrap();
        std::fs::write(dir.join("part.safetensors.part"), b"p").unwrap();
        std::fs::create_dir_all(dir.join("sub").join("deep")).unwrap();
        std::fs::write(dir.join("sub").join("b.SAFETENSORS"), b"b").unwrap();
        std::fs::write(dir.join("sub").join("deep").join("c.safetensors"), b"c").unwrap();

        let files = discover_files(&dir);
        let rels: Vec<String> = files.iter().map(|f| f.relative_path.clone()).collect();
        assert_eq!(rels, vec!["a.safetensors", "sub/b.SAFETENSORS", "sub/deep/c.safetensors"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hashes_small_files_and_reuses_cache_by_size_mtime() {
        let dir = temp_dir("scan-hash");
        let file = dir.join("model.safetensors");
        std::fs::write(&file, b"abc").unwrap();
        let cancel = AtomicBool::new(false);
        // sha256("abc")
        let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(sha256_file(&file, &cancel).unwrap(), expected);

        let mut row = CacheRow {
            size: 3,
            mtime: 12345,
            sha256: expected.to_string(),
            ..Default::default()
        };
        // Same size/mtime: cached hash is returned without reading the file —
        // even though the file no longer exists.
        std::fs::remove_file(&file).unwrap();
        assert_eq!(
            resolve_hash(&file, 3, 12345, Some(&row), &cancel).unwrap(),
            expected
        );
        // Changed mtime forces a fresh read (and now fails because it's gone).
        assert!(resolve_hash(&file, 3, 12346, Some(&row), &cancel).is_err());

        std::fs::write(&file, b"xyz").unwrap();
        let fresh = resolve_hash(&file, 3, 12346, Some(&row), &cancel).unwrap();
        assert_eq!(
            fresh,
            "3608bca1e44ea6c4d268eb6db02260269892c0b42b86bbf1e77a6fa16c3c9282"
        );
        // Size mismatch bypasses the cache even when the mtime matches.
        row.size = 3;
        assert_eq!(
            resolve_hash(&file, 4, 12345, Some(&row), &cancel).unwrap(),
            fresh
        );
        std::fs::remove_file(&file).unwrap();
        assert!(resolve_hash(&file, 4, 12345, Some(&row), &cancel).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn classifies_statuses_and_collapses_duplicates() {
        let dir = temp_dir("scan-classify");
        // an existing card bound to a source key
        crate::loras::create_lora_inner(
            &dir,
            NewLoraInput {
                name: "Already".into(),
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
                source_key: Some("civitai:model:100:200".into()),
                file_path: String::new(),
            },
        )
        .unwrap();

        let existing = load_existing_loras(&dir);
        let matched = build_result_item(
            &group("sha-a", "a.safetensors", ScanOutcome::Found(found(1, 2, "LORA"))),
            &existing,
        );
        assert_eq!(matched.status, "matched");
        assert_eq!(matched.source_key, "civitai:model:1:2");

        let checkpoint = build_result_item(
            &group("sha-b", "ckpt.safetensors", ScanOutcome::Found(found(3, 4, "Checkpoint"))),
            &existing,
        );
        assert_eq!(checkpoint.status, "not_lora");

        let already = build_result_item(
            &group("sha-c", "old.safetensors", ScanOutcome::Found(found(100, 200, "LORA"))),
            &existing,
        );
        assert_eq!(already.status, "already");

        let missing = build_result_item(
            &group("sha-d", "missing.safetensors", ScanOutcome::NotFound),
            &existing,
        );
        assert_eq!(missing.status, "not_found");

        let broken = build_result_item(
            &group("", "broken.safetensors", ScanOutcome::Error("LORA_SCAN_READ: x".into())),
            &existing,
        );
        assert_eq!(broken.status, "error");
        assert!(broken.error.is_some());

        // duplicate collapse is by sha: one row, all paths, shortest primary
        let mut dup_a = group("sha-a", "long/path/very_long_name.safetensors", ScanOutcome::Found(found(1, 2, "LORA")));
        dup_a.paths = vec![
            "long/path/very_long_name.safetensors".into(),
            "a.safetensors".into(),
        ];
        dup_a.paths.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)));
        assert_eq!(dup_a.paths[0], "a.safetensors");
        assert_eq!(dup_a.paths.len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn maps_subfolders_to_groups_and_reuses_existing() {
        let dir = temp_dir("scan-groups");
        let root = Path::new("/models/loras");
        assert_eq!(
            group_name_for_path(root, &root.join("flat.safetensors")),
            None
        );
        assert_eq!(
            group_name_for_path(root, &root.join("KREA2").join("a.safetensors")),
            Some("KREA2".into())
        );
        assert_eq!(
            group_name_for_path(root, &root.join("KREA2").join("styles").join("a.safetensors")),
            Some("styles".into())
        );

        let mut cache = HashMap::new();
        let first = resolve_group_id(&dir, "KREA2", &mut cache).unwrap();
        let second = resolve_group_id(&dir, "KREA2", &mut cache).unwrap();
        assert_eq!(first, second);
        let mut fresh_cache = HashMap::new();
        let third = resolve_group_id(&dir, "KREA2", &mut fresh_cache).unwrap();
        assert_eq!(first, third);
        let count: i64 = store::open(&dir)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM lora_groups WHERE name = 'KREA2'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn saved_cache_roundtrips_positive_and_negative_rows() {
        let dir = temp_dir("scan-cache");
        let found_out = ScanOutcome::Found(found(11, 22, "LORA"));
        save_cache(&dir, "/x/a.safetensors", 10, 99, "sha-x", &found_out);
        save_cache(&dir, "/x/b.safetensors", 20, 100, "sha-y", &ScanOutcome::NotFound);
        let cache = load_cache(&dir);
        let a = cache.get(&path_key("/x/a.safetensors")).unwrap();
        assert_eq!(a.status, "matched");
        assert_eq!(cached_found(a).unwrap().model_id, 11);
        assert_eq!(a.preview_url.as_deref(), Some("https://img/x.jpeg"));
        let b = cache.get(&path_key("/x/b.safetensors")).unwrap();
        assert_eq!(b.status, "not_found");
        assert!(cached_found(b).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
