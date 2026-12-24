//! Civitai model downloads installed into the user's ComfyUI folder.
//!
//! Each download streams straight into the target folder under a `.part`
//! suffix and is renamed to its final name once complete, so ComfyUI never
//! sees a half-written model. Pause drops the HTTP connection and resume asks
//! the server for the remaining bytes with a Range request. Task state lives
//! in memory for the session; completed files are recorded in the library DB
//! (`model_downloads`) so LoraShelf can show a "downloaded" badge and the
//! Explore popover can show recent downloads after a restart.

use crate::models::es;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::Emitter;

pub const DOWNLOADS_EVENT: &str = "downloads-changed";
const BROWSER_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CHUNK_BYTES: usize = 64 * 1024;
const MAX_REDIRECTS: usize = 8;
const MAX_HISTORY: usize = 50;
const PROGRESS_EMIT_MS: u64 = 120;
/// Cutoff written by "clear history". Rows completed before it stay in
/// `model_downloads` (installed badges keep working) but are hidden from the
/// downloads popover across restarts.
const HISTORY_CLEARED_KEY: &str = "downloads_history_cleared_at";

// ---------------------------------------------------------------- payloads

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DownloadStatus {
    Queued,
    Downloading,
    Paused,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Serialize, Clone, Debug)]
pub struct DownloadTask {
    pub id: String,
    pub model_id: i64,
    pub version_id: i64,
    pub file_id: i64,
    pub model_name: String,
    pub version_name: String,
    /// Civitai model type (Checkpoint / LORA / LoCon / DoRA / …).
    pub kind: String,
    /// Sanitized file name inside the target folder.
    pub file_name: String,
    /// ComfyUI subfolder the file is routed to (checkpoints, loras, …).
    pub target_subdir: String,
    /// Absolute path of the final model file.
    pub target_path: String,
    pub status: DownloadStatus,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    /// Machine-readable error code (CIVITAI_AUTH, CIVITAI_PAID_MODEL, …).
    pub error: Option<String>,
    pub created_at: String,
    pub completed_at: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct DownloadRequest {
    pub model_id: i64,
    pub version_id: i64,
    pub file_id: i64,
    #[serde(default)]
    pub model_name: String,
    #[serde(default)]
    pub version_name: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub file_name: String,
    /// File container format from Civitai ("SafeTensor", "GGUF", …).
    #[serde(default)]
    pub format: String,
    /// Civitai `sizeKB` for the file (used before Content-Length is known).
    #[serde(default)]
    pub size_kb: Option<f64>,
    /// Explore host the model was browsed on ("red" / "com").
    #[serde(default)]
    pub domain: Option<String>,
}

// ---------------------------------------------------------------- manager state

#[derive(Default)]
struct ControlState {
    paused: bool,
    cancelled: bool,
}

#[derive(Default)]
struct Control {
    state: Mutex<ControlState>,
    cv: Condvar,
}

impl Control {
    fn lock(&self) -> MutexGuard<'_, ControlState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn cancelled(&self) -> bool {
        self.lock().cancelled
    }

    fn paused(&self) -> bool {
        self.lock().paused
    }

    fn set_paused(&self, paused: bool) {
        let mut st = self.lock();
        st.paused = paused;
        if !paused {
            self.cv.notify_all();
        }
    }

    fn cancel(&self) {
        let mut st = self.lock();
        st.cancelled = true;
        self.cv.notify_all();
    }

    /// Blocks while paused. Returns true when the task was cancelled.
    fn wait_if_paused(&self) -> bool {
        let mut st = self.lock();
        while st.paused && !st.cancelled {
            st = self.cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        st.cancelled
    }
}

struct TaskEntry {
    task: DownloadTask,
    control: Option<Arc<Control>>,
}

struct Manager {
    tasks: Vec<TaskEntry>,
    history_loaded: bool,
    app: Option<tauri::AppHandle>,
}

fn manager() -> &'static Mutex<Manager> {
    static MANAGER: OnceLock<Mutex<Manager>> = OnceLock::new();
    MANAGER.get_or_init(|| {
        Mutex::new(Manager {
            tasks: Vec::new(),
            history_loaded: false,
            app: None,
        })
    })
}

fn lock_manager() -> MutexGuard<'static, Manager> {
    manager().lock().unwrap_or_else(|e| e.into_inner())
}

fn snapshot(m: &Manager) -> Vec<DownloadTask> {
    let mut tasks: Vec<DownloadTask> = m.tasks.iter().map(|e| e.task.clone()).collect();
    // Newest first: active downloads entered before older history rows.
    tasks.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    tasks
}

fn emit(app: Option<&tauri::AppHandle>, snap: &[DownloadTask]) {
    if let Some(app) = app {
        let _ = app.emit(DOWNLOADS_EVENT, snap);
    }
}

fn mutate_task(id: &str, f: impl FnOnce(&mut DownloadTask), emit_now: bool) {
    let (app, snap) = {
        let mut m = lock_manager();
        if let Some(entry) = m.tasks.iter_mut().find(|e| e.task.id == id) {
            f(&mut entry.task);
        }
        if !emit_now {
            return;
        }
        (m.app.clone(), snapshot(&m))
    };
    emit(app.as_ref(), &snap);
}

// ---------------------------------------------------------------- settings / routing

fn normalize_kind(kind: &str) -> String {
    kind.trim().to_ascii_lowercase()
}

/// True for Civitai types that live in ComfyUI's `loras` folder.
#[allow(dead_code)]
pub fn is_lora_kind(kind: &str) -> bool {
    matches!(
        normalize_kind(kind).as_str(),
        "lora" | "locon" | "dora" | "lycoris"
    )
}

/// Maps a Civitai model type to its ComfyUI `models/<subdir>` folder.
pub(crate) fn target_subdir(kind: &str) -> Result<&'static str, String> {
    let dir = match normalize_kind(kind).as_str() {
        "checkpoint" => "checkpoints",
        "lora" | "locon" | "dora" | "lycoris" => "loras",
        "controlnet" => "controlnet",
        "textualinversion" | "embedding" | "embed" => "embeddings",
        "upscaler" => "upscale_models",
        "vae" => "vae",
        "motionmodule" => "animatediff_models",
        "hypernetwork" => "hypernetworks",
        "clipvision" => "clip_vision",
        "unet" | "diffusionmodel" => "diffusion_models",
        _ => return Err("UNSUPPORTED_MODEL_KIND".to_string()),
    };
    Ok(dir)
}

/// GGUF files are quantized diffusion models that ComfyUI-GGUF expects in
/// `models/unet`, whatever Civitai types the upload as.
fn is_gguf(format: &str, file_name: &str) -> bool {
    format.trim().eq_ignore_ascii_case("gguf")
        || file_name.trim().to_ascii_lowercase().ends_with(".gguf")
}

pub(crate) fn target_subdir_for(
    kind: &str,
    format: &str,
    file_name: &str,
) -> Result<&'static str, String> {
    if is_gguf(format, file_name) {
        return Ok("unet");
    }
    target_subdir(kind)
}

/// Normalizes a user-chosen subfolder path relative to `models/<subdir>`:
/// forward slashes, no empty/dot/dot-dot segments, no filesystem-reserved
/// characters. Returns an error code (`INVALID_SUBDIR`) on unsafe input.
pub(crate) fn sanitize_relative_subdir(raw: &str) -> Result<String, String> {
    let replaced = raw.trim().replace('\\', "/");
    if replaced.len() > 400 {
        return Err("INVALID_SUBDIR".to_string());
    }
    let mut parts: Vec<String> = Vec::new();
    for piece in replaced.split('/') {
        let seg = piece.trim();
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." {
            return Err("INVALID_SUBDIR".to_string());
        }
        if seg.chars().any(|c| {
            c.is_control()
                || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        }) {
            return Err("INVALID_SUBDIR".to_string());
        }
        let clean = seg.trim_end_matches(['.', ' ']).to_string();
        if clean.is_empty() {
            return Err("INVALID_SUBDIR".to_string());
        }
        parts.push(clean);
    }
    if parts.is_empty() || parts.len() > 8 {
        return Err("INVALID_SUBDIR".to_string());
    }
    let joined = parts.join("/");
    if joined.len() > 240 {
        return Err("INVALID_SUBDIR".to_string());
    }
    Ok(joined)
}

/// Keeps only safe base-subdir keys and valid non-empty relative subpaths.
pub(crate) fn sanitize_subfolder_map(
    raw: HashMap<String, String>,
) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for (key, value) in raw {
        let base = key.trim();
        if base.is_empty()
            || base.contains('/')
            || base.contains('\\')
            || base == "."
            || base == ".."
        {
            continue;
        }
        if let Ok(rel) = sanitize_relative_subdir(&value) {
            out.insert(base.to_string(), rel);
        }
    }
    out
}

/// Full relative folder inside `models/`, e.g. `loras` or `loras/KREA2/styles`.
pub(crate) fn effective_subdir(
    base_subdir: &str,
    subfolders: &HashMap<String, String>,
) -> String {
    match subfolders.get(base_subdir).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(rel) => match sanitize_relative_subdir(rel) {
            Ok(clean) => format!("{base_subdir}/{clean}"),
            Err(_) => base_subdir.to_string(),
        },
        None => base_subdir.to_string(),
    }
}

fn sanitize_file_name(raw: &str, fallback: &str) -> String {
    let name = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        let bad = ch.is_control()
            || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*');
        out.push(if bad { '_' } else { ch });
    }
    let mut out = out.trim().trim_end_matches(['.', ' ']).to_string();
    if out.to_ascii_lowercase().ends_with(".part") {
        out.truncate(out.len() - 5);
    }
    if out.is_empty() || out == "." || out == ".." {
        out = fallback.to_string();
    }
    out
}

fn split_name_ext(name: &str) -> (String, Option<String>) {
    match name.rsplit_once('.') {
        Some((stem, ext))
            if !stem.is_empty() && !ext.is_empty() && !stem.ends_with(' ') =>
        {
            (stem.to_string(), Some(ext.to_string()))
        }
        _ => (name.to_string(), None),
    }
}

/// Picks the destination path for a file. An existing file with the expected
/// size counts as already downloaded; a different file with the same name is
/// never overwritten — the new download gets a " (2)" suffix instead.
fn unique_target(dir: &Path, file_name: &str, expected: Option<u64>) -> (PathBuf, bool) {
    let direct = dir.join(file_name);
    if !direct.exists() {
        return (direct, false);
    }
    if let Some(exp) = expected {
        if exp > 0 && fs::metadata(&direct).map(|m| m.len() == exp).unwrap_or(false) {
            return (direct, true);
        }
    }
    let (stem, ext) = split_name_ext(file_name);
    for n in 2..10_000u32 {
        let candidate = match &ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        let path = dir.join(candidate);
        if !path.exists() {
            return (path, false);
        }
    }
    let candidate = match &ext {
        Some(e) => format!("{stem}-{}.{e}", uuid::Uuid::new_v4()),
        None => format!("{stem}-{}", uuid::Uuid::new_v4()),
    };
    (dir.join(candidate), false)
}

fn part_path(final_path: &Path) -> PathBuf {
    let mut os = final_path.as_os_str().to_os_string();
    os.push(".part");
    PathBuf::from(os)
}

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339()
}

// ---------------------------------------------------------------- DB history

fn record_completed(dir: &Path, task: &DownloadTask) {
    let Ok(conn) = crate::store::open(dir) else { return };
    let completed_at = task.completed_at.clone().unwrap_or_else(now_rfc3339);
    let _ = conn.execute(
        "INSERT OR REPLACE INTO model_downloads
            (id, model_id, version_id, file_id, model_name, version_name, kind, file_name,
             target_subdir, target_path, total_bytes, created_at, completed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            task.id,
            task.model_id,
            task.version_id,
            task.file_id,
            task.model_name,
            task.version_name,
            task.kind,
            task.file_name,
            task.target_subdir,
            task.target_path,
            task.total_bytes as i64,
            task.created_at,
            completed_at,
        ],
    );
}

fn load_history(dir: &Path) -> Vec<DownloadTask> {
    let Ok(conn) = crate::store::open(dir) else { return Vec::new() };
    let cleared_at = crate::store::read_setting(&conn, HISTORY_CLEARED_KEY)
        .ok()
        .flatten()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(&value).ok());
    let models_dir = crate::store::read_setting(&conn, "comfyui_models_dir")
        .ok()
        .flatten()
        .unwrap_or_default();
    let recorded: Vec<DownloadTask> = {
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, model_id, version_id, file_id, model_name, version_name, kind, file_name,
                    target_subdir, target_path, total_bytes, created_at, completed_at
             FROM model_downloads ORDER BY completed_at DESC LIMIT ?1",
        ) else {
            return Vec::new();
        };
        let rows = stmt.query_map(params![MAX_HISTORY as i64], |r| {
            Ok(DownloadTask {
                id: r.get(0)?,
                model_id: r.get(1)?,
                version_id: r.get(2)?,
                file_id: r.get(3)?,
                model_name: r.get(4)?,
                version_name: r.get(5)?,
                kind: r.get(6)?,
                file_name: r.get(7)?,
                target_subdir: r.get(8)?,
                target_path: r.get(9)?,
                status: DownloadStatus::Completed,
                downloaded_bytes: r.get::<_, i64>(10)? as u64,
                total_bytes: r.get::<_, i64>(10)? as u64,
                error: None,
                created_at: r.get(11)?,
                completed_at: Some(r.get(12)?),
            })
        });
        match rows {
            Ok(iter) => iter.filter_map(|r| r.ok()).collect(),
            Err(_) => Vec::new(),
        }
    };
    let mut rescanned: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for mut task in recorded {
        if let Some(cleared) = cleared_at {
            let fresh = task
                .completed_at
                .as_deref()
                .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                .is_some_and(|done| done > cleared);
            if !fresh {
                continue;
            }
        }
        let rec = recorded_install(&task);
        let Some(resolved) = resolve_recorded_path(&models_dir, &rec, &mut rescanned) else {
            continue;
        };
        if resolved != task.target_path {
            heal_installed_path(&conn, &rec.id, &resolved);
            task.target_path = resolved;
        }
        out.push(task);
    }
    out
}

fn ensure_history_loaded(dir: &Path) {
    if lock_manager().history_loaded {
        return;
    }
    let history = load_history(dir);
    let mut m = lock_manager();
    if m.history_loaded {
        return;
    }
    m.history_loaded = true;
    for task in history {
        if !m.tasks.iter().any(|e| e.task.id == task.id) {
            m.tasks.push(TaskEntry {
                task,
                control: None,
            });
        }
    }
}

/// One installed model file recorded in `model_downloads`.
pub(crate) struct InstalledFile {
    pub model_id: i64,
    pub version_id: i64,
    pub target_path: String,
}

/// A `model_downloads` row before its file has been located on disk.
struct RecordedInstall {
    id: String,
    model_id: i64,
    version_id: i64,
    file_name: String,
    target_subdir: String,
    target_path: String,
    total_bytes: i64,
}

fn recorded_install(task: &DownloadTask) -> RecordedInstall {
    RecordedInstall {
        id: task.id.clone(),
        model_id: task.model_id,
        version_id: task.version_id,
        file_name: task.file_name.clone(),
        target_subdir: task.target_subdir.clone(),
        target_path: task.target_path.clone(),
        total_bytes: task.total_bytes as i64,
    }
}

// ---------------------------------------------------------------- folder index

/// Recursive index of the files inside one ComfyUI model folder. Built lazily
/// the first time a recorded file is missing from its download location, so
/// users can reorganise `models/loras` into subfolders without losing the
/// "downloaded" badge. Lookups stay in memory; the tree is only rescanned when
/// a file can't be found.
struct TreeIndex {
    files: HashMap<String, Vec<PathBuf>>,
}

fn tree_index() -> &'static Mutex<HashMap<String, TreeIndex>> {
    static INDEX: OnceLock<Mutex<HashMap<String, TreeIndex>>> = OnceLock::new();
    INDEX.get_or_init(|| Mutex::new(HashMap::new()))
}

fn scan_tree(root: &Path) -> HashMap<String, Vec<PathBuf>> {
    const MAX_DEPTH: usize = 16;
    let mut files: HashMap<String, Vec<PathBuf>> = HashMap::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else { continue };
            let is_dir = if kind.is_symlink() { path.is_dir() } else { kind.is_dir() };
            if is_dir {
                if depth < MAX_DEPTH {
                    stack.push((path, depth + 1));
                }
            } else if kind.is_file() || path.is_file() {
                let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                let lower = name.to_lowercase();
                if lower.ends_with(".part") {
                    continue;
                }
                files.entry(lower).or_default().push(path);
            }
        }
    }
    for paths in files.values_mut() {
        paths.sort();
    }
    files
}

/// Names a recorded file may appear under: the actual downloaded file name
/// (which may carry a " (2)" suffix) and the original CivitAI file name.
fn candidate_names(rec: &RecordedInstall) -> Vec<String> {
    let mut names = Vec::new();
    if let Some(base) = Path::new(&rec.target_path).file_name().and_then(|n| n.to_str()) {
        names.push(base.to_lowercase());
    }
    let original = rec.file_name.trim().to_lowercase();
    if !original.is_empty() && !names.contains(&original) {
        names.push(original);
    }
    names
}

fn pick_candidate(paths: &[PathBuf], expected_size: Option<u64>) -> Option<PathBuf> {
    let mut fallback: Option<&PathBuf> = None;
    for path in paths {
        if !path.is_file() {
            continue;
        }
        if let Some(size) = expected_size {
            if fs::metadata(path).map(|m| m.len() == size).unwrap_or(false) {
                return Some(path.clone());
            }
        }
        if fallback.is_none() {
            fallback = Some(path);
        }
    }
    fallback.cloned()
}

fn lookup_in_index(
    files: &HashMap<String, Vec<PathBuf>>,
    names: &[String],
    expected_size: Option<u64>,
) -> Option<PathBuf> {
    names
        .iter()
        .find_map(|name| files.get(name).and_then(|paths| pick_candidate(paths, expected_size)))
}

/// Returns the recorded path when the file is still there, otherwise searches
/// the model folder tree (`models/loras/**`, …). Each root is scanned at most
/// once per batch; subsequent lookups use the cached index and only trigger a
/// rescan when the file cannot be found.
fn resolve_recorded_path(
    models_dir: &str,
    rec: &RecordedInstall,
    rescanned: &mut HashSet<String>,
) -> Option<String> {
    if Path::new(&rec.target_path).is_file() {
        return Some(rec.target_path.clone());
    }
    let models_dir = models_dir.trim();
    let subdir = rec.target_subdir.trim();
    if models_dir.is_empty() || subdir.is_empty() {
        return None;
    }
    // Scan from the top-level model folder (`loras`), not a nested subfolder,
    // so files moved between subfolders are still found.
    let base_subdir = subdir.split(['/', '\\']).next().unwrap_or(subdir);
    let root = Path::new(models_dir).join(base_subdir);
    if !root.is_dir() {
        return None;
    }
    let names = candidate_names(rec);
    if names.is_empty() {
        return None;
    }
    let expected = (rec.total_bytes > 0).then_some(rec.total_bytes as u64);
    let key = root.to_string_lossy().into_owned();

    let cached = {
        let index = tree_index().lock().unwrap_or_else(|e| e.into_inner());
        index
            .get(&key)
            .and_then(|tree| lookup_in_index(&tree.files, &names, expected))
    };
    if let Some(path) = cached {
        return Some(path.to_string_lossy().into_owned());
    }

    if !rescanned.insert(key.clone()) {
        return None;
    }
    let files = scan_tree(&root);
    let found = lookup_in_index(&files, &names, expected);
    {
        let mut index = tree_index().lock().unwrap_or_else(|e| e.into_inner());
        index.insert(key, TreeIndex { files });
    }
    found.map(|path| path.to_string_lossy().into_owned())
}

/// Rewrites a moved file's recorded location so the next lookup hits it
/// directly, and keeps the in-memory download task pointing at the same file.
fn heal_installed_path(conn: &Connection, id: &str, new_path: &str) {
    let _ = conn.execute(
        "UPDATE model_downloads SET target_path = ?1 WHERE id = ?2",
        params![new_path, id],
    );
    let mut m = lock_manager();
    for entry in &mut m.tasks {
        if entry.task.id == id && entry.task.status == DownloadStatus::Completed {
            entry.task.target_path = new_path.to_string();
        }
    }
}

/// Installed files that still exist on disk, newest first. Files moved into
/// subfolders of their ComfyUI model folder are found through the cached
/// folder index and their records are healed to the new path.
pub(crate) fn list_installed(dir: &Path) -> Vec<InstalledFile> {
    let Ok(conn) = crate::store::open(dir) else {
        return Vec::new();
    };
    let models_dir = crate::store::read_setting(&conn, "comfyui_models_dir")
        .ok()
        .flatten()
        .unwrap_or_default();
    let recorded: Vec<RecordedInstall> = {
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, model_id, version_id, file_name, target_subdir, target_path, total_bytes
             FROM model_downloads ORDER BY completed_at DESC",
        ) else {
            return Vec::new();
        };
        let rows = stmt.query_map([], |r| {
            Ok(RecordedInstall {
                id: r.get(0)?,
                model_id: r.get(1)?,
                version_id: r.get(2)?,
                file_name: r.get(3)?,
                target_subdir: r.get(4)?,
                target_path: r.get(5)?,
                total_bytes: r.get(6)?,
            })
        });
        match rows {
            Ok(iter) => iter.filter_map(|r| r.ok()).collect(),
            Err(_) => Vec::new(),
        }
    };
    let mut rescanned: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for rec in recorded {
        let Some(resolved) = resolve_recorded_path(&models_dir, &rec, &mut rescanned) else {
            continue;
        };
        if resolved != rec.target_path {
            heal_installed_path(&conn, &rec.id, &resolved);
        }
        out.push(InstalledFile {
            model_id: rec.model_id,
            version_id: rec.version_id,
            target_path: resolved,
        });
    }
    out
}

/// Splits a LoraShelf origin key into (model id, optional version id).
fn parse_model_source_key(source_key: &str) -> Option<(i64, Option<i64>)> {
    let raw = source_key.strip_prefix("civitai:model:")?;
    let (model_raw, version_raw) = match raw.split_once(':') {
        Some((m, v)) => (m, Some(v)),
        None => (raw, None),
    };
    let model_id: i64 = model_raw.parse().ok()?;
    let version_id: Option<i64> = match version_raw {
        Some(v) => Some(v.parse().ok()?),
        None => None,
    };
    Some((model_id, version_id))
}

/// First installed file matching a LoraShelf origin key within a preloaded list.
pub(crate) fn installed_path_for(installed: &[InstalledFile], source_key: &str) -> Option<String> {
    let (model_id, version_id) = parse_model_source_key(source_key)?;
    installed
        .iter()
        .find(|f| {
            f.model_id == model_id
                && match version_id {
                    Some(v) => f.version_id == v,
                    None => true,
                }
        })
        .map(|f| f.target_path.clone())
}

/// Absolute path of an installed file matching a LoraShelf origin key
/// (`civitai:model:<modelId>[:<versionId>]`), or `None` when it is not on disk.
pub(crate) fn downloaded_path_for_key(dir: &Path, source_key: &str) -> Option<String> {
    let installed = list_installed(dir);
    installed_path_for(&installed, source_key)
}

/// Deletes an installed model file and forgets it everywhere: drops the file
/// (a missing file still cleans its records), removes its `model_downloads`
/// row and any completed session-history entry, then emits the refreshed list
/// so an open downloads popover drops the row immediately.
pub(crate) fn delete_installed_file(
    app: Option<&tauri::AppHandle>,
    dir: &Path,
    target: &str,
) -> Result<(), String> {
    match fs::remove_file(target) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(es(e)),
    }
    if let Ok(conn) = crate::store::open(dir) {
        conn.execute(
            "DELETE FROM model_downloads WHERE target_path = ?1",
            params![target],
        )
        .map_err(es)?;
    }
    let snap = {
        let mut m = lock_manager();
        m.tasks.retain(|e| {
            !(e.task.status == DownloadStatus::Completed && e.task.target_path == target)
        });
        snapshot(&m)
    };
    emit(app, &snap);
    Ok(())
}

// ---------------------------------------------------------------- HTTP

fn host_of(url: &str) -> &str {
    url.split("://")
        .nth(1)
        .unwrap_or("")
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
}

fn is_civitai_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "civitai.com"
        || h == "civitai.red"
        || h.ends_with(".civitai.com")
        || h.ends_with(".civitai.red")
}

fn join_url(base: &str, location: &str) -> String {
    if location.starts_with("http://") || location.starts_with("https://") {
        location.to_string()
    } else if let Some(rest) = location.strip_prefix("//") {
        format!("https://{rest}")
    } else if location.starts_with('/') {
        format!("https://{}{}", host_of(base), location)
    } else {
        let dir = base.rsplit_once('/').map(|(d, _)| d).unwrap_or(base);
        format!("{dir}/{location}")
    }
}

struct StreamResponse {
    status: u16,
    content_length: Option<u64>,
    reader: Box<dyn Read + Send + Sync + 'static>,
}

/// Opens the Civitai download endpoint, following redirects by hand so the
/// bearer token only goes to Civitai hosts (never to the storage CDN the
/// endpoint redirects to). Returns `CIVITAI_RANGE` for a stale Range offset so
/// the caller can restart from zero.
fn open_download_stream(ctx: &DownloadContext, offset: u64) -> Result<StreamResponse, String> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(60))
        .timeout_write(Duration::from_secs(60))
        .user_agent(BROWSER_UA)
        .build();
    let mut url = format!(
        "https://civitai.com/api/download/models/{}?fileId={}",
        ctx.version_id, ctx.file_id
    );
    for _ in 0..=MAX_REDIRECTS {
        let host = host_of(&url).to_string();
        let mut req = agent.get(&url).set("Accept", "*/*");
        if is_civitai_host(&host) {
            req = req
                .set("Origin", "https://civitai.com")
                .set("Referer", "https://civitai.com/");
            if !ctx.api_key.is_empty() {
                req = req.set("Authorization", &format!("Bearer {}", ctx.api_key));
            }
        }
        if offset > 0 {
            req = req.set("Range", &format!("bytes={offset}-"));
        }
        let resp = match req.call() {
            Ok(r) => r,
            Err(ureq::Error::Status(_, r)) => r,
            Err(e) => return Err(format!("CIVITAI_NETWORK: {e}")),
        };
        let status = resp.status();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(location) = resp.header("location").map(str::to_string) else {
                return Err("CIVITAI_NETWORK: redirect without location".to_string());
            };
            if location.contains("/login") {
                return Err("CIVITAI_AUTH".to_string());
            }
            url = join_url(&url, &location);
            continue;
        }
        if status == 401 || status == 403 {
            return Err("CIVITAI_AUTH".to_string());
        }
        if status == 404 {
            return Err("CIVITAI_NOT_FOUND".to_string());
        }
        if status == 416 {
            return Err("CIVITAI_RANGE".to_string());
        }
        if !(200..300).contains(&status) {
            return Err(format!("CIVITAI_NETWORK: HTTP {status}"));
        }
        let content_length = resp
            .header("Content-Length")
            .and_then(|s| s.trim().parse::<u64>().ok());
        let reader = resp.into_reader();
        return Ok(StreamResponse {
            status,
            content_length,
            reader,
        });
    }
    Err("CIVITAI_NETWORK: too many redirects".to_string())
}

fn fetch_json(agent: &ureq::Agent, url: &str, api_key: &str) -> Option<serde_json::Value> {
    let mut req = agent
        .get(url)
        .set("Origin", "https://civitai.com")
        .set("Referer", "https://civitai.com/")
        .set("Accept", "application/json");
    if !api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {api_key}"));
    }
    let resp = req.call().ok()?;
    let mut body = String::new();
    resp.into_reader()
        .take(8 * 1024 * 1024)
        .read_to_string(&mut body)
        .ok()?;
    serde_json::from_str(&body).ok()
}

/// Buzz-paid models are not downloadable for now. Check both the public REST
/// flag and the site tRPC paidAccess block; metadata failures are ignored so
/// an API hiccup never blocks a free download.
fn ensure_free_model(ctx: &DownloadContext) -> Result<(), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(20))
        .user_agent(BROWSER_UA)
        .build();
    let url = format!("https://civitai.com/api/v1/models/{}", ctx.model_id);
    let Some(model) = fetch_json(&agent, &url, &ctx.api_key) else {
        return Ok(());
    };
    if model
        .get("hasActivePaidAccess")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
    {
        return Err("CIVITAI_PAID_MODEL".to_string());
    }
    let version = model
        .get("modelVersions")
        .and_then(|v| v.as_array())
        .and_then(|list| {
            list.iter()
                .find(|v| v.get("id").and_then(|i| i.as_i64()) == Some(ctx.version_id))
        });
    if let Some(ver) = version {
        if let Ok(detail) = crate::browse::fetch_model_trpc_for(
            ctx.model_id,
            &ctx.api_key,
            ctx.domain.as_deref(),
        ) {
            if let Some(trpc_ver) = crate::civitai::trpc_version(&detail, ver) {
                if crate::browse::paid_access_of(Some(trpc_ver)).is_some() {
                    return Err("CIVITAI_PAID_MODEL".to_string());
                }
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- worker

struct DownloadContext {
    data_dir: PathBuf,
    id: String,
    model_id: i64,
    version_id: i64,
    file_id: i64,
    domain: Option<String>,
    api_key: String,
    final_path: PathBuf,
    temp_path: PathBuf,
    expected_size: Option<u64>,
    control: Arc<Control>,
}

enum ReadOutcome {
    Done,
    Paused,
    Cancelled,
    Error(std::io::Error),
}

fn fail_task(ctx: &DownloadContext, code: &str) {
    mutate_task(
        &ctx.id,
        |t| {
            t.status = DownloadStatus::Failed;
            t.error = Some(code.to_string());
        },
        true,
    );
}

fn cancel_task(ctx: &DownloadContext) {
    let _ = fs::remove_file(&ctx.temp_path);
    mutate_task(
        &ctx.id,
        |t| {
            t.status = DownloadStatus::Cancelled;
            t.error = None;
        },
        true,
    );
}

fn finish_completed(ctx: &DownloadContext, downloaded: u64) {
    let mut target = ctx.final_path.clone();
    if target.exists() {
        let same = fs::metadata(&target)
            .map(|m| m.len() == downloaded)
            .unwrap_or(false);
        if same {
            let _ = fs::remove_file(&ctx.temp_path);
        } else {
            let parent = target.parent().unwrap_or(Path::new("."));
            let name = target
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| ctx.id.clone());
            target = unique_target(parent, &name, None).0;
            if let Err(e) = fs::rename(&ctx.temp_path, &target) {
                fail_task(ctx, &format!("CIVITAI_IO: {e}"));
                return;
            }
        }
    } else if let Err(e) = fs::rename(&ctx.temp_path, &target) {
        fail_task(ctx, &format!("CIVITAI_IO: {e}"));
        return;
    }
    let target_str = target.to_string_lossy().into_owned();
    let completed_at = now_rfc3339();
    let mut finished: Option<DownloadTask> = None;
    mutate_task(
        &ctx.id,
        |t| {
            t.status = DownloadStatus::Completed;
            t.error = None;
            t.downloaded_bytes = downloaded;
            t.total_bytes = downloaded;
            t.target_path = target_str.clone();
            t.completed_at = Some(completed_at.clone());
            finished = Some(t.clone());
        },
        false,
    );
    if let Some(task) = finished {
        // Record history before the completed event so listeners that inspect
        // the DB right away (the LoraShelf auto-add) already see the row.
        record_completed(&ctx.data_dir, &task);
    }
    let (app, snap) = {
        let m = lock_manager();
        (m.app.clone(), snapshot(&m))
    };
    emit(app.as_ref(), &snap);
}

fn run_download(ctx: DownloadContext) {
    if let Err(code) = ensure_free_model(&ctx) {
        fail_task(&ctx, &code);
        return;
    }
    let mut fallback_total = ctx.expected_size.unwrap_or(0);
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    loop {
        if ctx.control.cancelled() {
            cancel_task(&ctx);
            return;
        }
        if ctx.control.wait_if_paused() {
            cancel_task(&ctx);
            return;
        }

        let mut file = match OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&ctx.temp_path)
        {
            Ok(f) => f,
            Err(e) => {
                fail_task(&ctx, &format!("CIVITAI_IO: {e}"));
                return;
            }
        };
        let offset = file.metadata().map(|m| m.len()).unwrap_or(0);

        let resp = match open_download_stream(&ctx, offset) {
            Ok(r) => r,
            Err(code) if code == "CIVITAI_RANGE" && offset > 0 => {
                // Local partial is longer than the remote file or the range
                // was rejected: start clean.
                let _ = fs::remove_file(&ctx.temp_path);
                fallback_total = ctx.expected_size.unwrap_or(0);
                mutate_task(
                    &ctx.id,
                    |t| {
                        t.downloaded_bytes = 0;
                        t.total_bytes = fallback_total;
                    },
                    true,
                );
                continue;
            }
            Err(code) => {
                fail_task(&ctx, &code);
                return;
            }
        };

        let partial = resp.status == 206;
        if offset > 0 && !partial {
            // Server ignored the Range header and sent the whole file.
            if let Err(e) = file.set_len(0).and_then(|_| file.seek(SeekFrom::Start(0))) {
                fail_task(&ctx, &format!("CIVITAI_IO: {e}"));
                return;
            }
        } else if partial {
            if let Err(e) = file.seek(SeekFrom::Start(offset)) {
                fail_task(&ctx, &format!("CIVITAI_IO: {e}"));
                return;
            }
        }

        let mut downloaded = if partial { offset } else { 0 };
        let total = if partial {
            resp.content_length
                .map(|n| offset + n)
                .or_else(|| (fallback_total >= downloaded).then_some(fallback_total))
                .unwrap_or(0)
        } else {
            resp.content_length
                .or_else(|| (fallback_total > 0).then_some(fallback_total))
                .unwrap_or(0)
        };
        if total > 0 {
            fallback_total = total;
        }

        mutate_task(
            &ctx.id,
            |t| {
                t.status = DownloadStatus::Downloading;
                t.downloaded_bytes = downloaded;
                t.total_bytes = total;
                t.error = None;
            },
            true,
        );

        let mut reader = resp.reader;
        let mut buf = vec![0u8; CHUNK_BYTES];
        let outcome = loop {
            if ctx.control.cancelled() {
                break ReadOutcome::Cancelled;
            }
            if ctx.control.paused() {
                break ReadOutcome::Paused;
            }
            match reader.read(&mut buf) {
                Ok(0) => break ReadOutcome::Done,
                Ok(n) => {
                    if let Err(e) = file.write_all(&buf[..n]) {
                        break ReadOutcome::Error(e);
                    }
                    downloaded += n as u64;
                    let now = Instant::now();
                    let emit_now =
                        now.duration_since(last_emit) >= Duration::from_millis(PROGRESS_EMIT_MS);
                    if emit_now {
                        last_emit = now;
                    }
                    mutate_task(
                        &ctx.id,
                        |t| {
                            t.downloaded_bytes = downloaded;
                            if total > 0 {
                                t.total_bytes = total;
                            }
                        },
                        emit_now,
                    );
                }
                Err(e) => {
                    if ctx.control.cancelled() {
                        break ReadOutcome::Cancelled;
                    }
                    if ctx.control.paused() {
                        break ReadOutcome::Paused;
                    }
                    break ReadOutcome::Error(e);
                }
            }
        };

        let _ = file.flush();
        drop(reader);
        drop(file);

        match outcome {
            ReadOutcome::Done => {
                finish_completed(&ctx, downloaded);
                return;
            }
            ReadOutcome::Cancelled => {
                cancel_task(&ctx);
                return;
            }
            ReadOutcome::Paused => {
                mutate_task(
                    &ctx.id,
                    |t| {
                        t.status = DownloadStatus::Paused;
                        t.downloaded_bytes = downloaded;
                        if total > 0 {
                            t.total_bytes = total;
                        }
                    },
                    true,
                );
                // Outer loop blocks on wait_if_paused, then resumes with Range.
            }
            ReadOutcome::Error(e) => {
                fail_task(&ctx, &format!("CIVITAI_NETWORK: {e}"));
                return;
            }
        }
    }
}

// ---------------------------------------------------------------- start

fn start_download(
    app: &tauri::AppHandle,
    dir: &Path,
    input: DownloadRequest,
) -> Result<DownloadTask, String> {
    ensure_history_loaded(dir);
    {
        let mut m = lock_manager();
        m.app = Some(app.clone());
    }

    if input.model_id <= 0 || input.version_id <= 0 || input.file_id <= 0 {
        return Err("CIVITAI_INVALID_REQUEST".to_string());
    }
    let base_subdir = target_subdir_for(&input.kind, &input.format, &input.file_name)?;

    let (models_dir, api_key, subdir) = {
        let conn = crate::store::open(dir)?;
        let settings = crate::store::read_settings(&conn)?;
        let api_key = crate::store::read_civitai_key(&conn)?;
        (
            settings.comfyui_models_dir.trim().to_string(),
            api_key,
            effective_subdir(base_subdir, &settings.download_subfolders),
        )
    };
    if models_dir.is_empty() || !Path::new(&models_dir).is_dir() {
        return Err("COMFYUI_DIR_MISSING".to_string());
    }
    if api_key.trim().is_empty() {
        return Err("CIVITAI_KEY_REQUIRED".to_string());
    }

    let id = format!("{}-{}", input.version_id, input.file_id);
    {
        let existing = {
            let m = lock_manager();
            m.tasks.iter().find(|e| e.task.id == id).map(|e| e.task.clone())
        };
        if let Some(task) = existing {
            match task.status {
                DownloadStatus::Queued
                | DownloadStatus::Downloading
                | DownloadStatus::Paused => return Ok(task),
                DownloadStatus::Completed => {
                    let rec = recorded_install(&task);
                    let mut rescanned = HashSet::new();
                    if let Some(path) = resolve_recorded_path(&models_dir, &rec, &mut rescanned) {
                        let mut task = task;
                        if path != task.target_path {
                            if let Ok(conn) = crate::store::open(dir) {
                                heal_installed_path(&conn, &rec.id, &path);
                            }
                            task.target_path = path;
                        }
                        return Ok(task);
                    }
                }
                _ => {}
            }
        }
    }

    let fallback = format!(
        "model-{}-{}.safetensors",
        input.model_id, input.version_id
    );
    let file_name = sanitize_file_name(&input.file_name, &fallback);
    let expected = input
        .size_kb
        .filter(|kb| kb.is_finite() && *kb > 0.0)
        .map(|kb| (kb * 1024.0).round() as u64);

    let dest_dir = Path::new(&models_dir).join(&subdir);
    fs::create_dir_all(&dest_dir).map_err(es)?;
    let (final_path, already) = unique_target(&dest_dir, &file_name, expected);
    let target_path = final_path.to_string_lossy().into_owned();
    let created_at = now_rfc3339();
    let model_name = {
        let t = input.model_name.trim();
        if t.is_empty() {
            format!("Model #{}", input.model_id)
        } else {
            t.to_string()
        }
    };
    let version_name = input.version_name.trim().to_string();

    if already {
        let task = DownloadTask {
            id: id.clone(),
            model_id: input.model_id,
            version_id: input.version_id,
            file_id: input.file_id,
            model_name,
            version_name,
            kind: input.kind.clone(),
            file_name,
            target_subdir: subdir.clone(),
            target_path,
            status: DownloadStatus::Completed,
            downloaded_bytes: expected.unwrap_or(0),
            total_bytes: expected.unwrap_or(0),
            error: None,
            created_at: created_at.clone(),
            completed_at: Some(created_at),
        };
        record_completed(dir, &task);
        let (app, snap) = {
            let mut m = lock_manager();
            m.tasks.retain(|e| e.task.id != id);
            m.tasks.push(TaskEntry {
                task: task.clone(),
                control: None,
            });
            (m.app.clone(), snapshot(&m))
        };
        emit(app.as_ref(), &snap);
        return Ok(task);
    }

    let temp_path = part_path(&final_path);
    let partial_bytes = fs::metadata(&temp_path).map(|m| m.len()).unwrap_or(0);
    let task = DownloadTask {
        id: id.clone(),
        model_id: input.model_id,
        version_id: input.version_id,
        file_id: input.file_id,
        model_name,
        version_name,
        kind: input.kind,
        file_name,
        target_subdir: subdir,
        target_path: target_path.clone(),
        status: DownloadStatus::Queued,
        downloaded_bytes: partial_bytes,
        total_bytes: expected.unwrap_or(0),
        error: None,
        created_at,
        completed_at: None,
    };
    let control = Arc::new(Control::default());
    {
        let mut m = lock_manager();
        m.tasks.retain(|e| e.task.id != id);
        m.tasks.push(TaskEntry {
            task: task.clone(),
            control: Some(control.clone()),
        });
        m.app = Some(app.clone());
    }
    {
        let snap = snapshot(&lock_manager());
        emit(Some(app), &snap);
    }

    let ctx = DownloadContext {
        data_dir: dir.to_path_buf(),
        id: id.clone(),
        model_id: input.model_id,
        version_id: input.version_id,
        file_id: input.file_id,
        domain: input.domain,
        api_key: api_key.trim().to_string(),
        final_path,
        temp_path,
        expected_size: expected,
        control,
    };
    if let Err(e) = std::thread::Builder::new()
        .name("civitai-download".to_string())
        .spawn(move || run_download(ctx))
    {
        mutate_task(
            &id,
            |t| {
                t.status = DownloadStatus::Failed;
                t.error = Some(format!("CIVITAI_IO: {e}"));
            },
            true,
        );
    }
    Ok(task)
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub async fn civitai_download_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    input: DownloadRequest,
) -> Result<DownloadTask, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || start_download(&app, &dir, input));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {}", es(e))),
    }
}

#[tauri::command]
pub fn civitai_downloads_list(
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<DownloadTask>, String> {
    ensure_history_loaded(&state.dir);
    Ok(snapshot(&lock_manager()))
}

#[tauri::command]
pub fn civitai_download_pause(id: String) -> Result<(), String> {
    let (app, snap) = {
        let mut m = lock_manager();
        let Some(entry) = m.tasks.iter_mut().find(|e| e.task.id == id) else {
            return Err("DOWNLOAD_NOT_FOUND".to_string());
        };
        let active = matches!(
            entry.task.status,
            DownloadStatus::Queued | DownloadStatus::Downloading | DownloadStatus::Paused
        );
        if !active {
            return Ok(());
        }
        if let Some(control) = &entry.control {
            control.set_paused(true);
        }
        entry.task.status = DownloadStatus::Paused;
        (m.app.clone(), snapshot(&m))
    };
    emit(app.as_ref(), &snap);
    Ok(())
}

#[tauri::command]
pub fn civitai_download_resume(id: String) -> Result<(), String> {
    let (app, snap) = {
        let mut m = lock_manager();
        let Some(entry) = m.tasks.iter_mut().find(|e| e.task.id == id) else {
            return Err("DOWNLOAD_NOT_FOUND".to_string());
        };
        if entry.task.status != DownloadStatus::Paused {
            return Ok(());
        }
        if let Some(control) = &entry.control {
            control.set_paused(false);
        }
        entry.task.status = DownloadStatus::Downloading;
        entry.task.error = None;
        (m.app.clone(), snapshot(&m))
    };
    emit(app.as_ref(), &snap);
    Ok(())
}

#[tauri::command]
pub fn civitai_download_cancel(id: String) -> Result<(), String> {
    let (app, snap) = {
        let mut m = lock_manager();
        let Some(entry) = m.tasks.iter_mut().find(|e| e.task.id == id) else {
            return Err("DOWNLOAD_NOT_FOUND".to_string());
        };
        match entry.task.status {
            DownloadStatus::Queued | DownloadStatus::Downloading | DownloadStatus::Paused => {
                if let Some(control) = &entry.control {
                    control.cancel();
                }
                entry.task.status = DownloadStatus::Cancelled;
                entry.task.error = None;
            }
            _ => {}
        }
        (m.app.clone(), snapshot(&m))
    };
    emit(app.as_ref(), &snap);
    Ok(())
}

/// Removes a finished (completed/failed/cancelled) entry from the session
/// list. Completed files stay in `model_downloads` for the shelf badge.
#[tauri::command]
pub fn civitai_download_clear(id: String) -> Result<Vec<DownloadTask>, String> {
    let (app, snap) = {
        let mut m = lock_manager();
        if let Some(entry) = m.tasks.iter().find(|e| e.task.id == id) {
            if matches!(
                entry.task.status,
                DownloadStatus::Queued | DownloadStatus::Downloading | DownloadStatus::Paused
            ) {
                return Err("DOWNLOAD_ACTIVE".to_string());
            }
            m.tasks.retain(|e| e.task.id != id);
        }
        (m.app.clone(), snapshot(&m))
    };
    emit(app.as_ref(), &snap);
    Ok(snap)
}

/// Clears the finished download history: drops completed/failed/cancelled rows
/// from the popover list and stores a cutoff so old history stays hidden after
/// a restart. Installed files and their `model_downloads` records remain for
/// the shelf badge; active downloads keep running.
#[tauri::command]
pub fn civitai_downloads_clear_history(
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<DownloadTask>, String> {
    let now = now_rfc3339();
    if let Ok(conn) = crate::store::open(&state.dir) {
        let _ = crate::store::put_setting(&conn, HISTORY_CLEARED_KEY, &now);
    }
    let (app, snap) = {
        let mut m = lock_manager();
        m.tasks.retain(|e| {
            matches!(
                e.task.status,
                DownloadStatus::Queued | DownloadStatus::Downloading | DownloadStatus::Paused
            )
        });
        (m.app.clone(), snapshot(&m))
    };
    emit(app.as_ref(), &snap);
    Ok(snap)
}

/// Lists existing subfolders inside `comfyui_models_dir/<subdir>` (relative
/// `/`-separated paths, sorted case-insensitively). Skips hidden folders and
/// symlinks; bounded in depth and count so large trees stay fast.
#[tauri::command]
pub async fn civitai_list_model_subdirs(
    state: tauri::State<'_, crate::AppState>,
    subdir: String,
) -> Result<Vec<String>, String> {
    let base = subdir.trim().to_string();
    if base.is_empty()
        || base == "."
        || base == ".."
        || base.contains('/')
        || base.contains('\\')
    {
        return Err("INVALID_SUBDIR".to_string());
    }
    let models_dir = {
        let conn = crate::store::open(&state.dir)?;
        crate::store::read_settings(&conn)?
            .comfyui_models_dir
            .trim()
            .to_string()
    };
    let handle = tauri::async_runtime::spawn_blocking(move || {
        let root = Path::new(&models_dir);
        if models_dir.is_empty() || !root.is_dir() {
            return Err("COMFYUI_DIR_MISSING".to_string());
        }
        let base_root = root.join(&base);
        if !base_root.is_dir() {
            return Ok(Vec::new());
        }
        const MAX_DEPTH: usize = 8;
        const MAX_DIRS: usize = 4000;
        let mut out: Vec<String> = Vec::new();
        let mut stack: Vec<(PathBuf, String, usize)> =
            vec![(base_root.clone(), String::new(), 0)];
        while let Some((dir, rel_prefix, depth)) = stack.pop() {
            if out.len() >= MAX_DIRS || depth >= MAX_DEPTH {
                continue;
            }
            let Ok(entries) = fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else { continue };
                if kind.is_symlink() {
                    continue;
                }
                if !kind.is_dir() {
                    continue;
                }
                let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                if name.starts_with('.') || name.starts_with('$') {
                    continue;
                }
                if name
                    .chars()
                    .any(|c| matches!(c, ':' | '"' | '<' | '>' | '|' | '?' | '*'))
                {
                    continue;
                }
                let rel = if rel_prefix.is_empty() {
                    name.clone()
                } else {
                    format!("{rel_prefix}/{name}")
                };
                out.push(rel.clone());
                stack.push((entry.path(), rel, depth + 1));
                if out.len() >= MAX_DIRS {
                    break;
                }
            }
        }
        out.sort_by_key(|a| a.to_lowercase());
        Ok(out)
    });
    handle
        .await
        .map_err(|e| format!("CIVITAI_IO: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_civitai_kinds_to_comfyui_folders() {
        assert_eq!(target_subdir("Checkpoint"), Ok("checkpoints"));
        assert_eq!(target_subdir("LORA"), Ok("loras"));
        assert_eq!(target_subdir("LoCon"), Ok("loras"));
        assert_eq!(target_subdir("DoRA"), Ok("loras"));
        assert_eq!(target_subdir("LyCORIS"), Ok("loras"));
        assert_eq!(target_subdir("Controlnet"), Ok("controlnet"));
        assert_eq!(target_subdir("TextualInversion"), Ok("embeddings"));
        assert_eq!(target_subdir("UPScaler"), Ok("upscale_models"));
        assert_eq!(target_subdir("VAE"), Ok("vae"));
        assert_eq!(target_subdir("MotionModule"), Ok("animatediff_models"));
        assert_eq!(target_subdir("Poses"), Err("UNSUPPORTED_MODEL_KIND".to_string()));
        assert_eq!(
            target_subdir_for("Checkpoint", "GGUF", "flux-q4.gguf"),
            Ok("unet")
        );
        assert_eq!(
            target_subdir_for("Checkpoint", "", "flux-Q8_0.GGUF"),
            Ok("unet")
        );
        assert_eq!(
            target_subdir_for("Checkpoint", "SafeTensor", "a.safetensors"),
            Ok("checkpoints")
        );
        assert!(is_lora_kind("LORA"));
        assert!(is_lora_kind("dora"));
        assert!(!is_lora_kind("Checkpoint"));
    }

    #[test]
    fn sanitizes_file_names() {
        assert_eq!(
            sanitize_file_name("iPodTouch_4thgen_KREA2_v2.safetensors", "fallback.bin"),
            "iPodTouch_4thgen_KREA2_v2.safetensors"
        );
        assert_eq!(
            sanitize_file_name("..\\..\\evil:name?.safetensors.part", "fallback.bin"),
            "evil_name_.safetensors"
        );
        assert_eq!(sanitize_file_name("   ", "fallback.bin"), "fallback.bin");
        assert_eq!(sanitize_file_name("..", "fallback.bin"), "fallback.bin");
    }

    #[test]
    fn unique_target_avoids_overwriting() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-dl-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let first = dir.join("a.safetensors");
        fs::write(&first, b"12345").unwrap();
        let (same, already) = unique_target(&dir, "a.safetensors", Some(5));
        assert_eq!(same, first);
        assert!(already);
        let (other, already2) = unique_target(&dir, "a.safetensors", Some(9));
        assert_eq!(other.file_name().unwrap(), "a (2).safetensors");
        assert!(!already2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitizes_relative_subdirs() {
        assert_eq!(
            sanitize_relative_subdir("KREA2/styles").unwrap(),
            "KREA2/styles"
        );
        assert_eq!(
            sanitize_relative_subdir(" /KREA2\\styles// ").unwrap(),
            "KREA2/styles"
        );
        assert_eq!(
            sanitize_relative_subdir("My Styles").unwrap(),
            "My Styles"
        );
        assert!(sanitize_relative_subdir("").is_err());
        assert!(sanitize_relative_subdir("   ").is_err());
        assert!(sanitize_relative_subdir("../outside").is_err());
        assert!(sanitize_relative_subdir("a/../../b").is_err());
        assert!(sanitize_relative_subdir("a/b/..").is_err());
        assert!(sanitize_relative_subdir("C:/evil").is_err());
        assert!(sanitize_relative_subdir("a\\b:c").is_err());
        assert!(sanitize_relative_subdir("a/bad?name").is_err());
        assert!(sanitize_relative_subdir(&"a/".repeat(9)).is_err());
    }

    #[test]
    fn resolves_effective_subdir_from_map() {
        let mut map = HashMap::new();
        map.insert("loras".to_string(), "KREA2/styles".to_string());
        map.insert("../bad".to_string(), "x".to_string());
        map.insert("checkpoints".to_string(), "../escape".to_string());
        let clean = sanitize_subfolder_map(map);
        assert_eq!(clean.len(), 1);
        assert_eq!(effective_subdir("loras", &clean), "loras/KREA2/styles");
        assert_eq!(effective_subdir("checkpoints", &clean), "checkpoints");
        assert_eq!(effective_subdir("vae", &clean), "vae");
    }

    #[test]
    fn nested_target_subdir_heals_within_base_loras_tree() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-dl-nested-lib-{}",
            uuid::Uuid::new_v4()
        ));
        let models = std::env::temp_dir().join(format!(
            "promptshelf-dl-nested-models-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let loras = models.join("loras");
        let custom = loras.join("KREA2").join("styles");
        fs::create_dir_all(&custom).unwrap();
        {
            let conn = crate::store::open(&dir).unwrap();
            crate::store::put_setting(&conn, "comfyui_models_dir", &models.to_string_lossy())
                .unwrap();
        }
        let file = custom.join("nested.safetensors");
        fs::write(&file, b"12345").unwrap();
        let mut task = moved_task("nested.safetensors", &file, 5);
        task.target_subdir = "loras/KREA2/styles".to_string();
        record_completed(&dir, &task);
        assert_eq!(
            downloaded_path_for_key(&dir, "civitai:model:70:80").as_deref(),
            Some(file.to_string_lossy().as_ref())
        );

        // Move the file elsewhere inside `models/loras`: the search must scan
        // the whole `loras` tree rather than only `loras/KREA2/styles`.
        let elsewhere = loras.join("Other").join("nested.safetensors");
        fs::create_dir_all(elsewhere.parent().unwrap()).unwrap();
        fs::rename(&file, &elsewhere).unwrap();
        assert_eq!(
            downloaded_path_for_key(&dir, "civitai:model:70:80").as_deref(),
            Some(elsewhere.to_string_lossy().as_ref())
        );
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&models);
    }

    #[test]
    fn joins_redirect_urls() {
        assert_eq!(
            join_url("https://civitai.com/api/download/models/1?fileId=2", "https://cdn.example/x"),
            "https://cdn.example/x"
        );
        assert_eq!(
            join_url("https://civitai.com/a/b", "/login?x=1"),
            "https://civitai.com/login?x=1"
        );
        assert!(is_civitai_host("civitai.red"));
        assert!(!is_civitai_host("cdn.example"));
    }

    #[test]
    fn resolves_downloaded_path_for_source_keys() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-dl-db-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("model.safetensors");
        fs::write(&file, b"model").unwrap();
        let task = DownloadTask {
            id: "3282797-3167028".to_string(),
            model_id: 2751876,
            version_id: 3282797,
            file_id: 3167028,
            model_name: "iPod".to_string(),
            version_name: "v2".to_string(),
            kind: "LORA".to_string(),
            file_name: "model.safetensors".to_string(),
            target_subdir: "loras".to_string(),
            target_path: file.to_string_lossy().into_owned(),
            status: DownloadStatus::Completed,
            downloaded_bytes: 5,
            total_bytes: 5,
            error: None,
            created_at: now_rfc3339(),
            completed_at: Some(now_rfc3339()),
        };
        record_completed(&dir, &task);
        assert_eq!(
            downloaded_path_for_key(&dir, "civitai:model:2751876:3282797").as_deref(),
            Some(task.target_path.as_str())
        );
        assert_eq!(
            downloaded_path_for_key(&dir, "civitai:model:2751876").as_deref(),
            Some(task.target_path.as_str())
        );
        assert!(downloaded_path_for_key(&dir, "civitai:model:999:1").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleting_installed_file_clears_disk_and_db() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-dl-delete-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("model.safetensors");
        fs::write(&file, b"model").unwrap();
        let task = DownloadTask {
            id: "1-2".to_string(),
            model_id: 10,
            version_id: 20,
            file_id: 30,
            model_name: "Model".to_string(),
            version_name: "v1".to_string(),
            kind: "LORA".to_string(),
            file_name: "model.safetensors".to_string(),
            target_subdir: "loras".to_string(),
            target_path: file.to_string_lossy().into_owned(),
            status: DownloadStatus::Completed,
            downloaded_bytes: 5,
            total_bytes: 5,
            error: None,
            created_at: now_rfc3339(),
            completed_at: Some(now_rfc3339()),
        };
        record_completed(&dir, &task);
        delete_installed_file(None, &dir, &task.target_path).unwrap();
        assert!(!file.exists());
        assert!(downloaded_path_for_key(&dir, "civitai:model:10:20").is_none());
        assert!(list_installed(&dir).is_empty());
        // A second call (file already gone) still succeeds cleanly.
        delete_installed_file(None, &dir, &task.target_path).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_cutoff_hides_old_rows_but_keeps_installed_files() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-dl-history-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("model.safetensors");
        fs::write(&file, b"model").unwrap();
        let task = |id: &str, completed_at: &str| DownloadTask {
            id: id.to_string(),
            model_id: 1,
            version_id: 2,
            file_id: 3,
            model_name: "Model".to_string(),
            version_name: "v1".to_string(),
            kind: "LORA".to_string(),
            file_name: "model.safetensors".to_string(),
            target_subdir: "loras".to_string(),
            target_path: file.to_string_lossy().into_owned(),
            status: DownloadStatus::Completed,
            downloaded_bytes: 5,
            total_bytes: 5,
            error: None,
            created_at: completed_at.to_string(),
            completed_at: Some(completed_at.to_string()),
        };
        record_completed(&dir, &task("old", "2026-01-01T00:00:00+00:00"));
        record_completed(&dir, &task("new", "2026-01-03T00:00:00+00:00"));
        let conn = crate::store::open(&dir).unwrap();
        crate::store::put_setting(&conn, HISTORY_CLEARED_KEY, "2026-01-02T00:00:00+00:00")
            .unwrap();
        drop(conn);
        let history = load_history(&dir);
        assert_eq!(
            history.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            vec!["new"]
        );
        assert_eq!(list_installed(&dir).len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    fn moved_task(file_name: &str, target_path: &Path, size: u64) -> DownloadTask {
        DownloadTask {
            id: "70-80".to_string(),
            model_id: 70,
            version_id: 80,
            file_id: 90,
            model_name: "Moved".to_string(),
            version_name: "v1".to_string(),
            kind: "LORA".to_string(),
            file_name: file_name.to_string(),
            target_subdir: "loras".to_string(),
            target_path: target_path.to_string_lossy().into_owned(),
            status: DownloadStatus::Completed,
            downloaded_bytes: size,
            total_bytes: size,
            error: None,
            created_at: now_rfc3339(),
            completed_at: Some(now_rfc3339()),
        }
    }

    #[test]
    fn finds_installed_file_moved_into_subfolders() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-dl-moved-lib-{}",
            uuid::Uuid::new_v4()
        ));
        let models = std::env::temp_dir().join(format!(
            "promptshelf-dl-moved-models-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let loras = models.join("loras");
        fs::create_dir_all(&loras).unwrap();
        let original = loras.join("moved_lora.safetensors");
        fs::write(&original, b"model-data").unwrap();
        {
            let conn = crate::store::open(&dir).unwrap();
            crate::store::put_setting(&conn, "comfyui_models_dir", &models.to_string_lossy())
                .unwrap();
        }
        let task = moved_task("moved_lora.safetensors", &original, 10);
        record_completed(&dir, &task);

        assert_eq!(
            downloaded_path_for_key(&dir, "civitai:model:70:80").as_deref(),
            Some(original.to_string_lossy().as_ref())
        );

        let moved_dir = loras.join("KREA2").join("Styles");
        fs::create_dir_all(&moved_dir).unwrap();
        let moved = moved_dir.join("moved_lora.safetensors");
        fs::rename(&original, &moved).unwrap();

        let resolved = downloaded_path_for_key(&dir, "civitai:model:70:80").unwrap();
        assert_eq!(Path::new(&resolved), moved.as_path());
        // The moved location is remembered so the next lookup needs no scan.
        let conn = crate::store::open(&dir).unwrap();
        let stored: String = conn
            .query_row(
                "SELECT target_path FROM model_downloads WHERE id = ?1",
                params![task.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, resolved);

        delete_installed_file(None, &dir, &resolved).unwrap();
        assert!(!moved.exists());
        assert!(downloaded_path_for_key(&dir, "civitai:model:70:80").is_none());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&models);
    }

    #[test]
    fn rescans_folder_index_only_when_file_is_missing() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-dl-rescan-lib-{}",
            uuid::Uuid::new_v4()
        ));
        let models = std::env::temp_dir().join(format!(
            "promptshelf-dl-rescan-models-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let loras = models.join("loras");
        fs::create_dir_all(&loras).unwrap();
        {
            let conn = crate::store::open(&dir).unwrap();
            crate::store::put_setting(&conn, "comfyui_models_dir", &models.to_string_lossy())
                .unwrap();
        }
        let task = moved_task("again.safetensors", &loras.join("again.safetensors"), 5);
        fs::write(&loras.join("again.safetensors"), b"12345").unwrap();
        record_completed(&dir, &task);

        fs::create_dir_all(loras.join("First")).unwrap();
        let first = loras.join("First").join("again.safetensors");
        fs::rename(loras.join("again.safetensors"), &first).unwrap();
        let found = downloaded_path_for_key(&dir, "civitai:model:70:80").unwrap();
        assert_eq!(Path::new(&found), first.as_path());

        fs::create_dir_all(loras.join("Second").join("Deep")).unwrap();
        let second = loras.join("Second").join("Deep").join("again.safetensors");
        fs::rename(&first, &second).unwrap();
        let found = downloaded_path_for_key(&dir, "civitai:model:70:80").unwrap();
        assert_eq!(Path::new(&found), second.as_path());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&models);
    }

    #[test]
    fn prefers_moved_file_with_matching_size() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-dl-size-lib-{}",
            uuid::Uuid::new_v4()
        ));
        let models = std::env::temp_dir().join(format!(
            "promptshelf-dl-size-models-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let loras = models.join("loras");
        fs::create_dir_all(loras.join("A")).unwrap();
        fs::create_dir_all(loras.join("B")).unwrap();
        fs::write(loras.join("A").join("same.safetensors"), b"one").unwrap();
        let target = loras.join("B").join("same.safetensors");
        fs::write(&target, b"longer").unwrap();
        {
            let conn = crate::store::open(&dir).unwrap();
            crate::store::put_setting(&conn, "comfyui_models_dir", &models.to_string_lossy())
                .unwrap();
        }
        let task = moved_task("same.safetensors", &loras.join("same.safetensors"), 6);
        record_completed(&dir, &task);

        let found = downloaded_path_for_key(&dir, "civitai:model:70:80").unwrap();
        assert_eq!(Path::new(&found), target.as_path());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&models);
    }
}
