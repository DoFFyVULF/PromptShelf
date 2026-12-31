//! Civitai browsing: read-only feeds for the Explore view.
//!
//! Nothing is downloaded, staged or saved here — the commands return the same
//! shapes the site's own gallery uses (thumbnails, prompts, stats, resources).
//! Saving a photo stays the import flow's job, so browsing can never leave a
//! temp file behind.
//!
//! Two hosts are supported. `civitai.com` is the default, SFW-oriented host;
//! `civitai.red` serves the full catalogue and wants a browser-like
//! User-Agent/Referer to pass its bot gate. Both go through the Rust HTTP
//! client, which sidesteps the webview's CORS restrictions entirely.

use crate::models::{MetaItem, WorkflowNode};
use chrono::{DateTime, Duration, Months, SecondsFormat, Timelike, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration as StdDuration, SystemTime, UNIX_EPOCH};

const IMAGE_LIMIT: u32 = 36;
const MODEL_LIMIT: u32 = 24;
const MAX_BODY: u64 = 12 * 1024 * 1024;
const MAX_DESCRIPTION: usize = 2400;
const BROWSER_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// ---------------------------------------------------------------- payloads

#[derive(Serialize, Clone, Default)]
pub struct BrowseStats {
    pub likes: i64,
    pub hearts: i64,
    pub laughs: i64,
    pub cries: i64,
    pub comments: i64,
    pub downloads: i64,
    /// Buzz tipped to the uploader (the API only exposes this on some rows).
    pub buzz: i64,
}

#[derive(Serialize, Clone)]
pub struct BrowseImage {
    pub id: i64,
    /// Grid thumbnail (`width=450`, optimized webp where Civitai has one).
    pub url: String,
    /// Detail render (`width=1200`).
    pub display_url: String,
    /// The untouched original, for "open in browser" and full-size viewing.
    pub full_url: String,
    /// `image` | `video` | `audio`.
    pub media_type: String,
    /// Poster frame for videos; empty for stills.
    pub thumbnail_url: String,
    pub width: i64,
    pub height: i64,
    /// "None" | "Soft" | "Mature" | "X".
    pub nsfw: String,
    /// Civitai's numeric bit level (1 PG, 2 PG-13, 4 R, 8 X). The label is
    /// what the UI shows; the number is what the gallery can compare.
    pub nsfw_level: i64,
    pub username: String,
    pub created_at: String,
    pub base_model: String,
    pub stats: BrowseStats,
    pub post_id: Option<i64>,
    /// A short prompt head for the hover reveal ("" when none was published).
    pub prompt: String,
    /// The image carries a ComfyUI graph (`meta.comfy`) the detail card can
    /// copy. Read from the feed's metadata so tiles can advertise it on hover.
    pub has_workflow: bool,
    /// Node count of that graph; 0 when `has_workflow` is false.
    pub workflow_node_count: usize,
}

#[derive(Serialize)]
pub struct BrowseImagePage {
    pub items: Vec<BrowseImage>,
    pub next_cursor: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct BrowseResource {
    pub kind: String,
    /// Model title ("Krea 2 NSFW V5"), or the version title when the model
    /// title is unknown. The card prints this as the primary line.
    pub name: String,
    /// Version title ("v3"); empty when unknown or already shown as `name`.
    pub version_name: String,
    /// Parent model id, so the card can link to `/models/<id>`.
    pub model_id: Option<i64>,
    pub weight: Option<f64>,
    pub model_version_id: Option<i64>,
}

#[derive(Serialize)]
pub struct BrowseImageDetail {
    pub image: BrowseImage,
    pub prompt: String,
    pub negative_prompt: String,
    pub resources: Vec<BrowseResource>,
    pub tags: Vec<String>,
    pub params: Vec<MetaItem>,
    /// The author's ComfyUI graph when the page embeds one; `None` for plain
    /// renders. Explore has no download action, so the JSON rides along and
    /// the detail card copies it straight to the clipboard.
    pub workflow: Option<BrowseWorkflow>,
    pub page_url: String,
    pub post_url: Option<String>,
}

/// Compact ComfyUI graph summary for the Explore card: the counts and node
/// classes PromptShelf shows on an imported card, plus the graph itself as
/// pretty JSON for the copy button.
#[derive(Serialize, Clone)]
pub struct BrowseWorkflow {
    pub engine: String,
    pub node_count: usize,
    pub link_count: usize,
    pub group_count: usize,
    pub node_types: Vec<WorkflowNode>,
    /// Ready-to-copy graph JSON (UI format when available, else API prompt).
    pub json: String,
}

#[derive(Serialize, Clone)]
pub struct BrowseModel {
    pub id: i64,
    pub name: String,
    /// Checkpoint / LORA / Controlnet / …
    pub kind: String,
    /// Model has active Buzz-paid download access (`hasActivePaidAccess`).
    pub paid: bool,
    pub base_models: Vec<String>,
    pub username: String,
    pub created_at: String,
    pub stats: BrowseStats,
    pub tags: Vec<String>,
    pub nsfw: bool,
    pub supports_generation: bool,
    pub cover_url: String,
    pub cover_display_url: String,
    pub cover_width: i64,
    pub cover_height: i64,
    pub version_id: Option<i64>,
    pub version_name: String,
    pub version_count: usize,
    pub description: String,
    pub page_url: String,
}

#[derive(Serialize)]
pub struct BrowseModelPage {
    pub items: Vec<BrowseModel>,
    pub next_cursor: Option<String>,
}

#[derive(Serialize, Clone, Default)]
pub struct BrowseUserStats {
    pub followers: i64,
    pub likes: i64,
    pub downloads: i64,
    pub reactions: i64,
    pub uploads: i64,
}

#[derive(Serialize, Clone)]
pub struct BrowseUserBadge {
    pub name: String,
    pub description: String,
    pub image_url: String,
    /// The badge currently shown beside the username.
    pub equipped: bool,
}

#[derive(Serialize, Clone)]
pub struct BrowseUserProfile {
    pub id: i64,
    pub username: String,
    pub avatar_url: String,
    pub created_at: String,
    pub bio: String,
    pub stats: BrowseUserStats,
    pub badges: Vec<BrowseUserBadge>,
    pub page_url: String,
}

#[derive(Serialize, Clone)]
pub struct BrowsePaidAccess {
    /// Current price for download access, in Buzz.
    pub price: i64,
    /// Pre-sale list price while a creator sale is running.
    pub list_price: Option<i64>,
    /// Percent off while the sale is percent-based (40 → −40%).
    pub discount_percent: Option<i64>,
    /// RFC3339 end of the sale; empty when open-ended or there is no sale.
    pub sale_ends_at: String,
    /// RFC3339 end of the access window; empty for permanent access.
    pub ends_at: String,
}

/// One downloadable file attached to a model version. Civitai versions often
/// ship several variants (precision, quantization, format) with the same
/// version id but a different file id, so the detail view lets the user pick
/// the exact file to install.
#[derive(Serialize, Clone)]
pub struct BrowseModelFile {
    pub id: i64,
    pub name: String,
    /// Size in KiB.
    pub size_kb: Option<f64>,
    /// File container format reported by the uploader (e.g. SafeTensor, GGUF).
    pub format: String,
    /// Civitai file type ("Model", "VAE", "Training Data", …).
    pub file_type: String,
    /// The file Civitai marks as the version's main download.
    pub primary: bool,
    /// Direct download link for this file.
    pub download_url: String,
}

#[derive(Serialize, Clone)]
pub struct BrowseModelVersion {
    pub id: i64,
    pub name: String,
    pub base_model: String,
    pub published_at: String,
    pub downloads: i64,
    pub likes: i64,
    /// Size of the primary downloadable file in KiB.
    pub size_kb: Option<f64>,
    /// File container format reported by the uploader (e.g. SafeTensor).
    pub format: String,
    /// Civitai file id of the primary download (for `/api/download/models/...`).
    pub file_id: Option<i64>,
    /// Original file name of the primary download.
    pub file_name: String,
    /// Direct download link for the primary file.
    pub download_url: String,
    /// All downloadable files of this version, primary file first.
    pub files: Vec<BrowseModelFile>,
    /// The version's own changelog/notes (plain text, capped).
    pub description: String,
    /// Creator-charged download access (Buzz price), when the version is paid.
    pub paid_access: Option<BrowsePaidAccess>,
    /// Training steps / epochs as shown on the CivitAI model page (absent
    /// when the version does not publish them).
    pub training_steps: Option<i64>,
    pub training_epochs: Option<i64>,
    /// Usage tips ("Strength: 1.5", "Clip skip: 2", …) derived from the
    /// version's settings block; empty when the site lists none.
    pub usage_tips: Vec<MetaItem>,
    pub images: Vec<BrowseImage>,
}

#[derive(Serialize)]
pub struct BrowseModelDetail {
    pub model: BrowseModel,
    pub description: String,
    pub versions: Vec<BrowseModelVersion>,
    pub gallery: Vec<BrowseImage>,
}

#[derive(Serialize)]
pub struct BrowseEnums {
    pub model_types: Vec<String>,
    pub base_models: Vec<String>,
    pub image_sorts: Vec<String>,
    pub model_sorts: Vec<String>,
    pub periods: Vec<String>,
    pub checkpoint_types: Vec<String>,
    pub nsfw_levels: Vec<String>,
}

// ---------------------------------------------------------------- queries

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct ImageQuery {
    pub cursor: Option<String>,
    pub limit: Option<u32>,
    pub sort: Option<String>,
    pub period: Option<String>,
    pub nsfw: Option<String>,
    pub base_model: Option<String>,
    pub tag: Option<String>,
    pub media_type: Option<String>,
    pub username: Option<String>,
    /// Restrict the feed to the previews of one model version (used by the
    /// model modal's gallery carousel).
    pub model_version_id: Option<i64>,
    /// Free-text site search (`/images?query=…`). The public feed API ignores
    /// `query`, so this uses the site's semantic image search with the rest of
    /// the selected filters. Empty means the plain feed.
    pub query: Option<String>,
    /// "Metadata only" modifier from the site's filter popover. The public
    /// API cannot apply it server-side (`withMeta` only embeds the object),
    /// so `images_page` filters on the returned meta instead.
    pub meta_only: Option<bool>,
    /// "Hide already saved" modifier: drop images whose `civitai:images:<id>`
    /// origin already lives in the local library. Applied locally against an
    /// indexed id set and filled across feed pages so the wall stays dense.
    pub hide_saved: Option<bool>,
    pub domain: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct ModelQuery {
    pub cursor: Option<String>,
    pub limit: Option<u32>,
    pub sort: Option<String>,
    pub period: Option<String>,
    pub nsfw: Option<String>,
    pub base_model: Option<String>,
    pub model_type: Option<String>,
    pub query: Option<String>,
    pub tag: Option<String>,
    pub checkpoint_type: Option<String>,
    pub supports_generation: Option<bool>,
    pub from_platform: Option<bool>,
    pub early_access: Option<bool>,
    pub domain: Option<String>,
}

// ---------------------------------------------------------------- http

fn host(domain: Option<&str>) -> &'static str {
    match domain {
        Some(d) if d.eq_ignore_ascii_case("red") => "https://civitai.red",
        _ => "https://civitai.com",
    }
}

fn agent(domain: Option<&str>) -> ureq::Agent {
    let full = host(domain).ends_with(".red");
    ureq::AgentBuilder::new()
        .timeout_connect(StdDuration::from_secs(8))
        .timeout_read(StdDuration::from_secs(45))
        .user_agent(if full { BROWSER_UA } else { "PromptShelf/0.2" })
        .build()
}

/// The semantic search endpoint is a site tRPC call, not the public REST API;
/// it also sits behind the `.red` bot gate, so it always sends the browser UA.
fn semantic_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(StdDuration::from_secs(8))
        .timeout_read(StdDuration::from_secs(45))
        .user_agent(BROWSER_UA)
        .build()
}

fn api_key(dir: &Path) -> String {
    crate::store::open(dir)
        .and_then(|c| crate::store::read_civitai_key(&c))
        .unwrap_or_default()
}

fn get_json(
    agent: &ureq::Agent,
    domain: Option<&str>,
    path: &str,
    api_key: &str,
) -> Result<Value, String> {
    let host = host(domain);
    let mut req = agent
        .get(&format!("{host}{path}"))
        .set("Origin", host)
        .set("Referer", &format!("{host}/"))
        .set("Accept", "application/json");
    if !api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {api_key}"));
    }
    match req.call() {
        Ok(resp) => {
            let mut body = String::new();
            resp.into_reader()
                .take(MAX_BODY)
                .read_to_string(&mut body)
                .map_err(|e| format!("CIVITAI_NETWORK: {e}"))?;
            serde_json::from_str(&body).map_err(|e| format!("CIVITAI_NETWORK: bad json: {e}"))
        }
        Err(ureq::Error::Status(429, _)) => Err("CIVITAI_RATE_LIMIT".to_string()),
        Err(ureq::Error::Status(401, _)) | Err(ureq::Error::Status(403, _)) => {
            Err("CIVITAI_AUTH".to_string())
        }
        Err(ureq::Error::Status(404, _)) => Err("CIVITAI_NOT_FOUND".to_string()),
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

/// Site tRPC calls expect the same origin/referer and client headers the web
/// app sends; `x-client-date` is a fresh millisecond timestamp per request.
fn get_trpc_json(
    agent: &ureq::Agent,
    domain: Option<&str>,
    path: &str,
    api_key: &str,
) -> Result<Value, String> {
    let host = host(domain);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut req = agent
        .get(&format!("{host}{path}"))
        .set("Origin", host)
        .set("Referer", &format!("{host}/images"))
        .set("Accept", "application/json")
        .set("x-client", "web")
        .set("x-client-version", "5.1.668")
        .set("x-client-date", &now.to_string())
        .set("x-page-route", "/images");
    if !api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {api_key}"));
    }
    match req.call() {
        Ok(resp) => {
            let mut body = String::new();
            resp.into_reader()
                .take(MAX_BODY)
                .read_to_string(&mut body)
                .map_err(|e| format!("CIVITAI_NETWORK: {e}"))?;
            serde_json::from_str(&body).map_err(|e| format!("CIVITAI_NETWORK: bad json: {e}"))
        }
        Err(ureq::Error::Status(code, resp)) => {
            let mut body = String::new();
            let _ = resp.into_reader().take(2_000).read_to_string(&mut body);
            Err(trpc_status_error(code, &body))
        }
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

/// Fold tRPC's HTTP status and error body into the app's stable error codes.
/// Rate limiting can arrive as a 429 or as a JSON error body, so check both.
/// Error bodies can also arrive in the devalue encoding (see `decode_devalue`).
fn trpc_status_error(code: u16, body: &str) -> String {
    if let Ok(parsed) = serde_json::from_str::<Value>(body) {
        let error = parsed.get("error").unwrap_or(&parsed);
        if let Some(message) = trpc_error_message(error).or_else(|| trpc_error_message(&parsed)) {
            return classify_trpc_error_message(&message);
        }
    }
    let upper = body.to_ascii_uppercase();
    if upper.contains("FAILED AUTHENTICATION") {
        return "CIVITAI_KEY_REJECTED".to_string();
    }
    if upper.contains("SEARCH_REFUSED") {
        return "CIVITAI_SEARCH_REFUSED".to_string();
    }
    if code == 429 || upper.contains("TOO_MANY_REQUESTS") || upper.contains("RATE_LIMIT") {
        return "CIVITAI_RATE_LIMIT".to_string();
    }
    match code {
        401 | 403 => "CIVITAI_AUTH".to_string(),
        404 => "CIVITAI_NOT_FOUND".to_string(),
        _ => format!("CIVITAI_NETWORK: HTTP {code}: {body}"),
    }
}

fn classify_trpc_error_message(message: &str) -> String {
    let upper = message.to_ascii_uppercase();
    if upper.contains("FAILED AUTHENTICATION") {
        return "CIVITAI_KEY_REJECTED".to_string();
    }
    if message.eq_ignore_ascii_case("search_refused") || upper.contains("SEARCH_REFUSED") {
        return "CIVITAI_SEARCH_REFUSED".to_string();
    }
    if upper.contains("TOO_MANY_REQUESTS") || upper.contains("RATE_LIMIT") {
        return "CIVITAI_RATE_LIMIT".to_string();
    }
    if upper.contains("FORBIDDEN") || upper.contains("UNAUTHORIZED") {
        return "CIVITAI_AUTH".to_string();
    }
    format!("CIVITAI_NETWORK: {message}")
}

/// tRPC error payloads come in a few shapes: a plain string, an object with
/// `message`/`json`, or — for authenticated requests — a devalue-encoded
/// string. Normalise them to the message text.
fn trpc_error_message(error: &Value) -> Option<String> {
    let decoded = match error {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.starts_with('[') || trimmed.starts_with('{') {
                match serde_json::from_str::<Value>(trimmed) {
                    Ok(Value::Array(arr)) => decode_devalue_array(&arr),
                    Ok(other) => other,
                    Err(_) => Value::String(s.clone()),
                }
            } else {
                Value::String(s.clone())
            }
        }
        Value::Array(arr) => decode_devalue_array(arr),
        other => other.clone(),
    };
    match decoded {
        Value::String(s) if !s.trim().is_empty() => Some(s),
        Value::Object(map) => {
            for key in ["message", "json"] {
                match map.get(key) {
                    Some(Value::String(s)) if !s.trim().is_empty() => return Some(s.clone()),
                    Some(Value::Object(inner)) => {
                        if let Some(s) = inner.get("message").and_then(Value::as_str) {
                            if !s.trim().is_empty() {
                                return Some(s.to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }
            map.get("data")
                .and_then(|d| d.get("code"))
                .and_then(Value::as_str)
                .map(str::to_string)
        }
        _ => None,
    }
}

/// A tRPC error delivered inside an otherwise successful JSON envelope.
fn trpc_payload_error(v: &Value) -> Option<String> {
    let error = v.get("error")?;
    let message = trpc_error_message(error)?;
    Some(classify_trpc_error_message(&message))
}

const DEVALUE_MAX_DEPTH: usize = 96;

/// The site's tRPC endpoint answers with devalue (`[root, ...values]`) once a
/// request is authenticated with an API key, while anonymous requests get the
/// plain `{json: …}` envelope. Decode both into ordinary JSON values.
fn decode_devalue_array(arr: &[Value]) -> Value {
    let mut memo = HashMap::new();
    decode_devalue_at(arr, 0, 0, &mut memo)
}

fn decode_devalue_at(
    arr: &[Value],
    idx: usize,
    depth: usize,
    memo: &mut HashMap<usize, Value>,
) -> Value {
    if let Some(v) = memo.get(&idx) {
        return v.clone();
    }
    if depth > DEVALUE_MAX_DEPTH {
        return Value::Null;
    }
    let Some(entry) = arr.get(idx) else {
        return Value::Null;
    };
    let out = match entry {
        Value::Array(list) => {
            if list.len() >= 2 {
                if let Some(tag) = list[0].as_str() {
                    match tag {
                        "Date" | "BigInt" => list[1].clone(),
                        "RegExp" => Value::String(
                            list.get(1).and_then(Value::as_str).unwrap_or("").to_string(),
                        ),
                        "Set" => Value::Array(
                            list[1..]
                                .iter()
                                .map(|e| decode_devalue_inline(arr, e, depth + 1, memo))
                                .collect(),
                        ),
                        _ => Value::Array(
                            list.iter()
                                .map(|e| decode_devalue_inline(arr, e, depth + 1, memo))
                                .collect(),
                        ),
                    }
                } else {
                    Value::Array(
                        list.iter()
                            .map(|e| decode_devalue_inline(arr, e, depth + 1, memo))
                            .collect(),
                    )
                }
            } else {
                Value::Array(
                    list.iter()
                        .map(|e| decode_devalue_inline(arr, e, depth + 1, memo))
                        .collect(),
                )
            }
        }
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                let resolved = match v.as_i64() {
                    Some(n) if n < 0 => Value::Null,
                    Some(n) => decode_devalue_at(arr, n as usize, depth + 1, memo),
                    None => decode_devalue_inline(arr, v, depth + 1, memo),
                };
                out.insert(k.clone(), resolved);
            }
            Value::Object(out)
        }
        Value::Number(n) if n.as_i64().is_some_and(|i| i < 0) => Value::Null,
        other => other.clone(),
    };
    memo.insert(idx, out.clone());
    out
}

fn decode_devalue_inline(
    arr: &[Value],
    value: &Value,
    depth: usize,
    memo: &mut HashMap<usize, Value>,
) -> Value {
    match value {
        Value::Number(n) => match n.as_i64() {
            Some(i) if i < 0 => Value::Null,
            Some(i) => decode_devalue_at(arr, i as usize, depth, memo),
            None => Value::Number(n.clone()),
        },
        Value::Array(list) => Value::Array(
            list.iter()
                .map(|e| decode_devalue_inline(arr, e, depth + 1, memo))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), decode_devalue_inline(arr, v, depth + 1, memo));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Unwrap a tRPC success payload. Anonymous requests return
/// `result.data.json`; authenticated ones return a devalue string in
/// `result.data` (or a raw JSON string with the same shape).
fn trpc_result_payload(v: &Value) -> Result<Value, String> {
    let data = v
        .pointer("/result/data")
        .ok_or_else(|| "CIVITAI_NETWORK: unexpected search response".to_string())?;
    match data {
        Value::Object(map) => {
            if let Some(json) = map.get("json") {
                return match json {
                    Value::String(s) => decode_trpc_data_string(s),
                    other if other.is_object() || other.is_array() => Ok(other.clone()),
                    _ => Err("CIVITAI_NETWORK: unexpected search response".to_string()),
                };
            }
            Ok(data.clone())
        }
        Value::String(s) => decode_trpc_data_string(s),
        Value::Array(arr) => Ok(decode_devalue_array(arr)),
        _ => Err("CIVITAI_NETWORK: unexpected search response".to_string()),
    }
}

fn decode_trpc_data_string(s: &str) -> Result<Value, String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err("CIVITAI_NETWORK: unexpected search response".to_string());
    }
    let parsed: Value = serde_json::from_str(trimmed)
        .map_err(|e| format!("CIVITAI_NETWORK: bad search json: {e}"))?;
    if let Some(arr) = parsed.as_array() {
        return Ok(decode_devalue_array(arr));
    }
    Ok(parsed)
}

/// Retry only hiccups: rate-limit bursts, transport failures, bad JSON and
/// 5xx. Validation errors and auth refusals are answered immediately.
fn transient_semantic_error(err: &str) -> bool {
    if err == "CIVITAI_RATE_LIMIT" {
        return true;
    }
    if !err.starts_with("CIVITAI_NETWORK:") {
        return false;
    }
    !err.starts_with("CIVITAI_NETWORK: HTTP 4")
}

fn get_trpc_json_with_retry(
    agent: &ureq::Agent,
    domain: Option<&str>,
    path: &str,
    api_key: &str,
) -> Result<Value, String> {
    let backoff = [500_u64, 1_500];
    let mut attempt = 0;
    loop {
        let outcome = match get_trpc_json(agent, domain, path, api_key) {
            Ok(v) => match trpc_payload_error(&v) {
                Some(err) => Err(err),
                None => Ok(v),
            },
            Err(err) => Err(err),
        };
        match outcome {
            Ok(v) => return Ok(v),
            Err(err) => {
                if attempt >= backoff.len() || !transient_semantic_error(&err) {
                    return Err(err);
                }
                std::thread::sleep(StdDuration::from_millis(backoff[attempt]));
                attempt += 1;
            }
        }
    }
}

/// The website's own model JSON — the same payload embedded in a model page's
/// `__NEXT_DATA__`. Unlike the public `/api/v1/models/{id}` response, it
/// carries each version's `settings` and `trainedWords`, which the Lora import
/// needs for usage tips and trigger words.
pub(crate) fn fetch_model_trpc(id: i64, api_key: &str) -> Result<Value, String> {
    fetch_model_trpc_for(id, api_key, None)
}

/// Same site payload for a chosen Explore domain. Kept separate so the
/// browse detail can stay on `.red` when the user picked it.
pub(crate) fn fetch_model_trpc_for(
    id: i64,
    api_key: &str,
    domain: Option<&str>,
) -> Result<Value, String> {
    let input = json!({ "json": { "id": id, "excludeTrainingData": true } });
    let path = format!("/api/trpc/model.getById?input={}", enc(&input.to_string()));
    let agent = semantic_agent();
    match get_trpc_json_with_retry(&agent, domain, &path, api_key) {
        Ok(v) => trpc_result_payload(&v),
        // a stored key that the site rejects must not break the anonymous read
        Err(err) if err == "CIVITAI_AUTH" && !api_key.is_empty() => {
            let v = get_trpc_json_with_retry(&agent, domain, &path, "")?;
            trpc_result_payload(&v)
        }
        Err(err) => Err(err),
    }
}

/// Image tag ids are learned from the image feed (`withTags=true`) and kept
/// for the session; the public API has no name→id lookup of its own.
fn tag_cache() -> &'static Mutex<HashMap<String, i64>> {
    static CACHE: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn tag_id(tag: &str) -> Option<i64> {
    let key = tag.trim().to_lowercase();
    if key.is_empty() {
        return None;
    }
    tag_cache().lock().ok()?.get(&key).copied()
}

/// Percent-encode one query value (spaces, commas, pipes…). The values are
/// Civitai's own enum labels ("Most Reactions", "SDXL 1.0"), so this is all
/// the escaping a query string needs.
fn enc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn param(params: &mut Vec<String>, key: &str, value: Option<&str>) {
    if let Some(v) = value.map(str::trim).filter(|v| !v.is_empty()) {
        params.push(format!("{key}={}", enc(v)));
    }
}

/// Array filters arrive from the UI as a comma-joined string. Civitai expects
/// them as repeated query keys (`baseModels=A&baseModels=B`); sending one
/// comma-encoded value makes `/models` match nothing at all.
fn multi_values(value: Option<&str>) -> Vec<&str> {
    value
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .collect()
}

fn multi_param(params: &mut Vec<String>, key: &str, value: Option<&str>) {
    for v in multi_values(value) {
        params.push(format!("{key}={}", enc(v)));
    }
}

fn flag(params: &mut Vec<String>, key: &str, value: Option<bool>) {
    if let Some(v) = value {
        params.push(format!("{key}={v}"));
    }
}

// ---------------------------------------------------------------- json helpers

fn scalar(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        let s = s.trim();
        return if s.is_empty() {
            None
        } else {
            Some(s.to_string())
        };
    }
    if let Some(n) = v.as_i64() {
        return Some(n.to_string());
    }
    if let Some(n) = v.as_f64() {
        if n.fract() == 0.0 {
            return Some(format!("{n:.0}"));
        }
        return Some(format!("{n}"));
    }
    if let Some(b) = v.as_bool() {
        return Some(b.to_string());
    }
    None
}

fn num(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(|n| n.as_f64())
}

fn int(v: &Value, key: &str) -> i64 {
    v.get(key)
        .and_then(|n| n.as_i64())
        .or_else(|| v.get(key).and_then(|n| n.as_f64()).map(|n| n as i64))
        .unwrap_or(0)
}

fn int_opt(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(|n| {
        n.as_i64()
            .or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
    })
}

fn text(v: &Value, key: &str) -> String {
    v.get(key).and_then(scalar).unwrap_or_default()
}

/// Civitai sends `nsfwLevel` in two shapes: string labels ("None", "Soft",
/// "Mature", "X") on the image feed, numbers (1/2/4/8/16 bit flags) on
/// model-version previews. A safe image carries `nsfwLevel: null` and a
/// numeric `browsingLevel`. Normalise everything to a canonical flag
/// (1 PG, 2 PG-13, 4 R, 8 X) so the label and the gallery's content filter
/// agree.
fn canonical_nsfw(level: i64) -> i64 {
    if level & 8 != 0 || level & 16 != 0 {
        8
    } else if level & 4 != 0 {
        4
    } else if level & 2 != 0 {
        2
    } else {
        1
    }
}

fn nsfw_level_of(v: &Value) -> i64 {
    match v.get("nsfwLevel") {
        Some(Value::Number(n)) => return canonical_nsfw(n.as_i64().unwrap_or(1)),
        Some(Value::String(s)) => match s.as_str() {
            "None" => return 1,
            "Soft" => return 2,
            "Mature" => return 4,
            "X" => return 8,
            other => {
                if let Ok(n) = other.parse::<i64>() {
                    return canonical_nsfw(n);
                }
            }
        },
        _ => {}
    }
    // Null / missing `nsfwLevel`: the feed's `browsingLevel` has the number.
    let level = v.get("browsingLevel").and_then(|n| n.as_i64()).unwrap_or(1);
    canonical_nsfw(level)
}

fn nsfw_label(level: i64) -> &'static str {
    match canonical_nsfw(level) {
        8 => "X",
        4 => "Mature",
        2 => "Soft",
        _ => "None",
    }
}

fn stats_of(v: &Value) -> BrowseStats {
    let s = v.get("stats").unwrap_or(&Value::Null);
    // Feed rows use `likeCount`; the semantic search rows use `…AllTime`.
    let metric = |key: &str| {
        let all = format!("{key}AllTime");
        if s.get(&all).is_some() {
            int(s, &all)
        } else {
            int(s, key)
        }
    };
    BrowseStats {
        likes: metric("likeCount").max(int(s, "thumbsUpCount")),
        hearts: metric("heartCount"),
        laughs: metric("laughCount"),
        cries: metric("cryCount"),
        comments: metric("commentCount"),
        downloads: metric("downloadCount"),
        buzz: metric("tippedAmountCount"),
    }
}

/// `/images?withMeta=true` wraps the generation data one level deeper:
///   item.meta = { id: <imageId>, meta: { seed, prompt, resources, … } }
fn meta_view(item: &Value) -> Option<&Value> {
    let m = item.get("meta")?;
    if m.get("meta").is_some() && m.get("id").is_some() {
        m.get("meta")
    } else {
        Some(m)
    }
}

/// Whether an image row carries generation metadata at all. The public API
/// omits `meta` entirely when the uploader published none, and returns an
/// empty object for a bare placeholder, so a non-empty meta object is the
/// "Metadata only" modifier's whole test.
fn has_metadata(item: &Value) -> bool {
    meta_view(item)
        .and_then(|m| m.as_object())
        .is_some_and(|obj| !obj.is_empty())
}

fn pick(meta: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(v) = meta.get(*key).and_then(scalar) {
            if !v.trim().is_empty() {
                return Some(v);
            }
        }
    }
    None
}

/// Civitai serves one original asset through an on-the-fly resizer:
/// `…/original=true/<name>.jpeg`. Swapping that segment asks for a sized,
/// optimized render instead of the full 10 MB original.
fn sized(url: &str, width: u32) -> String {
    let marker = "/original=true/";
    if url.contains(marker) {
        url.replace(marker, &format!("/width={width},optimized=true/"))
    } else {
        url.to_string()
    }
}

fn image_from_value(v: &Value) -> Option<BrowseImage> {
    let full = text(v, "url");
    if full.is_empty() {
        return None;
    }
    // Feed images carry an id; version images inside a model detail often only
    // carry a hash. Derive a stable pseudo-id from the hash prefix so the
    // gallery can still key and de-duplicate them.
    let id = v
        .get("id")
        .and_then(|n| n.as_i64())
        .or_else(|| {
            let hash = text(v, "hash");
            let head: String = hash.chars().take(15).collect();
            i64::from_str_radix(&head, 16).ok()
        })
        .unwrap_or(0);
    let meta = meta_view(v).unwrap_or(&Value::Null);
    let prompt = pick(meta, &["prompt", "positivePrompt"]).unwrap_or_default();
    let workflow_nodes = workflow_node_count(meta);
    let nsfw_level = nsfw_level_of(v);
    let media_type = {
        let kind = text(v, "type");
        if kind.is_empty() {
            "image".to_string()
        } else {
            kind
        }
    };
    let thumbnail_url = v
        .pointer("/thumbnail/url")
        .and_then(scalar)
        .unwrap_or_default();
    let still = media_type == "image";
    Some(BrowseImage {
        id,
        url: if !still && !thumbnail_url.is_empty() {
            thumbnail_url.clone()
        } else {
            sized(&full, 450)
        },
        display_url: if still {
            sized(&full, 1200)
        } else {
            full.clone()
        },
        full_url: full,
        media_type,
        thumbnail_url,
        width: int(v, "width"),
        height: int(v, "height"),
        nsfw: nsfw_label(nsfw_level).to_string(),
        nsfw_level,
        username: {
            let direct = text(v, "username");
            if direct.is_empty() {
                v.pointer("/user/username")
                    .and_then(scalar)
                    .unwrap_or_default()
            } else {
                direct
            }
        },
        created_at: text(v, "createdAt"),
        base_model: {
            let b = text(v, "baseModel");
            if b.is_empty() {
                text(meta, "baseModel")
            } else {
                b
            }
        },
        stats: stats_of(v),
        post_id: v.get("postId").and_then(|n| n.as_i64()),
        prompt: prompt.chars().take(280).collect(),
        has_workflow: workflow_nodes.is_some(),
        workflow_node_count: workflow_nodes.unwrap_or(0),
    })
}

fn strip_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let decoded = out
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn model_from_value(v: &Value, host: &str) -> Option<BrowseModel> {
    let id = v.get("id").and_then(|n| n.as_i64())?;
    let versions = v.get("modelVersions").and_then(|x| x.as_array());
    let latest = versions.and_then(|a| a.first());
    let version_id = latest.and_then(|m| m.get("id")).and_then(|n| n.as_i64());
    // Prefer a cover that is not mature: the gallery grid is a first
    // impression, and the content filter can still be widened inside the
    // detail panel.
    let images = latest
        .and_then(|m| m.get("images"))
        .and_then(|x| x.as_array());
    let cover = images.and_then(|a| {
        a.iter()
            .find(|i| nsfw_level_of(i) <= 1)
            .or_else(|| a.first())
    });
    let (cover_url, cover_display, cw, ch) = match cover {
        Some(img) => {
            let url = text(img, "url");
            (
                sized(&url, 450),
                sized(&url, 900),
                int(img, "width"),
                int(img, "height"),
            )
        }
        None => (String::new(), String::new(), 0, 0),
    };
    let description = strip_html(&text(v, "description"));
    Some(BrowseModel {
        id,
        name: text(v, "name"),
        kind: text(v, "type"),
        paid: v
            .get("hasActivePaidAccess")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        base_models: v
            .get("baseModels")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(scalar).collect())
            .unwrap_or_default(),
        username: v
            .pointer("/creator/username")
            .and_then(scalar)
            .unwrap_or_default(),
        created_at: latest.map(|m| text(m, "publishedAt")).unwrap_or_default(),
        stats: stats_of(v),
        tags: v
            .get("tags")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(scalar).take(12).collect())
            .unwrap_or_default(),
        nsfw: v.get("nsfw").and_then(|b| b.as_bool()).unwrap_or(false),
        supports_generation: v
            .get("supportsGeneration")
            .and_then(|b| b.as_bool())
            .unwrap_or(false),
        cover_url,
        cover_display_url: cover_display,
        cover_width: cw,
        cover_height: ch,
        version_id,
        version_name: latest.map(|m| text(m, "name")).unwrap_or_default(),
        version_count: versions.map(|a| a.len()).unwrap_or(0),
        description: description.chars().take(MAX_DESCRIPTION).collect(),
        page_url: match version_id {
            Some(vid) => format!("{host}/models/{id}?modelVersionId={vid}"),
            None => format!("{host}/models/{id}"),
        },
    })
}

/// Merge one resource row into the list. The current schema arrives first and
/// the legacy `meta.resources` row only fills in what it missed (usually the
/// weight), so an image never lists the same LoRA twice.
fn push_resource(
    out: &mut Vec<BrowseResource>,
    kind: String,
    model_name: String,
    version_name: String,
    weight: Option<f64>,
    model_id: Option<i64>,
    vid: Option<i64>,
) {
    let kind = if kind.is_empty() {
        "other".into()
    } else {
        kind
    };
    // Without a model title the version title is all we have; don't print it
    // on both lines of the card.
    let (name, ver) = if model_name.is_empty() {
        (version_name, String::new())
    } else {
        (model_name, version_name)
    };
    if name.is_empty() && vid.is_none() {
        return;
    }
    let existing = out.iter_mut().find(|r| {
        if !r.kind.eq_ignore_ascii_case(&kind) {
            return false;
        }
        let same_version = vid.is_some() && r.model_version_id == vid;
        let versions_differ =
            vid.is_some() && r.model_version_id.is_some() && r.model_version_id != vid;
        let same_model =
            !versions_differ && model_id.is_some() && r.model_id == model_id;
        // A name match is only safe when at least one row has no version id;
        // two explicit versions of one model are two different rows.
        let same_name = (vid.is_none() || r.model_version_id.is_none())
            && !name.is_empty()
            && (r.name.eq_ignore_ascii_case(&name)
                || (!ver.is_empty() && r.name.eq_ignore_ascii_case(&ver)));
        same_version || same_model || same_name
    });
    if let Some(r) = existing {
        if r.name.is_empty() {
            r.name = name;
        }
        if r.version_name.is_empty()
            && !ver.is_empty()
            && !ver.eq_ignore_ascii_case(&r.name)
        {
            r.version_name = ver;
        }
        if r.model_id.is_none() {
            r.model_id = model_id;
        }
        if r.model_version_id.is_none() {
            r.model_version_id = vid;
        }
        if r.weight.is_none() {
            r.weight = weight;
        }
        return;
    }
    out.push(BrowseResource {
        kind,
        name,
        version_name: ver,
        model_id,
        weight,
        model_version_id: vid,
    });
}

/// Resources arrive in two generations of the schema: the current
/// `meta.civitaiResources` (type/weight/modelVersionId/modelVersionName) and
/// the legacy `meta.resources` (type/name/weight/hash). Merge both, preferring
/// the richer entry, and keep the list stable for the detail panel.
fn resources_of(meta: &Value) -> Vec<BrowseResource> {
    let mut out: Vec<BrowseResource> = Vec::new();

    if let Some(list) = meta.get("civitaiResources").and_then(|x| x.as_array()) {
        for r in list {
            push_resource(
                &mut out,
                text(r, "type"),
                text(r, "modelName"),
                text(r, "modelVersionName"),
                num(r, "weight").or_else(|| num(r, "strength")),
                int_opt(r, "modelId"),
                int_opt(r, "modelVersionId"),
            );
        }
    }
    if let Some(list) = meta.get("resources").and_then(|x| x.as_array()) {
        for r in list {
            // Legacy rows carry only one title; treat it as the model name
            // unless the row itself distinguishes the two.
            let model_name = {
                let n = text(r, "modelName");
                if n.is_empty() {
                    text(r, "name")
                } else {
                    n
                }
            };
            push_resource(
                &mut out,
                text(r, "type"),
                model_name,
                text(r, "modelVersionName"),
                num(r, "weight").or_else(|| num(r, "strength")),
                int_opt(r, "modelId"),
                int_opt(r, "modelVersionId"),
            );
        }
    }
    out
}

/// The generation parameters worth showing, in the order the site shows them.
const PARAM_KEYS: &[(&str, &[&str])] = &[
    ("Sampler", &["sampler", "Sampler"]),
    ("Steps", &["steps", "Steps"]),
    ("CFG scale", &["cfgScale", "cfg", "CFG scale"]),
    ("Seed", &["seed", "Seed"]),
    ("Size", &["Size", "size"]),
    ("Clip skip", &["clipSkip", "Clip skip"]),
    ("Model", &["Model", "model"]),
    ("VAE", &["VAE", "vae"]),
];

fn params_of(meta: &Value) -> Vec<MetaItem> {
    let mut out: Vec<MetaItem> = Vec::new();
    let mut used: Vec<&str> = vec![
        "prompt",
        "positivePrompt",
        "negativePrompt",
        "negative_prompt",
        "Negative prompt",
        "negative",
        "uc",
        "resources",
        "civitaiResources",
        "hashes",
        "comfy",
        "workflow",
        "baseModel",
        "civitai",
        "id",
        "meta",
        "Size",
        "size",
        "sampler",
        "steps",
        "cfgScale",
        "seed",
        "clipSkip",
        "Model",
        "VAE",
    ];
    for (label, keys) in PARAM_KEYS {
        if let Some(v) = pick(meta, keys) {
            out.push(MetaItem {
                k: (*label).to_string(),
                v,
            });
        }
    }
    // Everything else that is short and scalar: draft flags, remix ids,
    // scheduler names… Skipped keys are the ones already shown or handled
    // elsewhere, so the panel never repeats the prompt.
    if let Some(obj) = meta.as_object() {
        let mut extras = 0;
        for (k, v) in obj {
            if extras >= 8 || used.iter().any(|u| u.eq_ignore_ascii_case(k)) {
                continue;
            }
            if let Some(s) = scalar(v) {
                if s.len() <= 80 {
                    used.push(k);
                    out.push(MetaItem { k: k.clone(), v: s });
                    extras += 1;
                }
            }
        }
    }
    out
}

// ---------------------------------------------------------------- commands

/// The author's ComfyUI graph itself. Mirrors the importer's choice: the UI
/// `workflow` wins over the API `prompt`, so the copied JSON reopens in
/// ComfyUI exactly as it was built.
fn comfy_graph_of(meta: &Value) -> Option<Value> {
    let comfy = crate::civitai::comfy_graph(meta)?;
    comfy
        .get("workflow")
        .filter(|w| w.is_object())
        .or_else(|| comfy.get("prompt").filter(|p| p.is_object()))
        .cloned()
}

/// Node count of a UI-format (`nodes` array) or API-format (`{id: node}`)
/// graph — the same measure the compact workflow summary reports.
fn graph_node_count(graph: &Value) -> usize {
    graph
        .get("nodes")
        .and_then(|n| n.as_array())
        .map(|n| n.len())
        .or_else(|| graph.as_object().map(|o| o.len()))
        .unwrap_or(0)
}

/// Cheap "has workflow" check for feed rows: parses the graph, counts nodes,
/// but skips the pretty JSON `workflow_of` builds for the detail card.
fn workflow_node_count(meta: &Value) -> Option<usize> {
    let graph = comfy_graph_of(meta)?;
    let count = graph_node_count(&graph);
    (count > 0).then_some(count)
}

/// The author's ComfyUI graph, summarised for the card and serialised for the
/// clipboard.
fn workflow_of(meta: &Value) -> Option<BrowseWorkflow> {
    let graph = comfy_graph_of(meta)?;
    let node_count = graph_node_count(&graph);
    if node_count == 0 {
        return None;
    }
    Some(BrowseWorkflow {
        engine: "ComfyUI".to_string(),
        node_count,
        link_count: graph
            .get("links")
            .and_then(|l| l.as_array())
            .map(|l| l.len())
            .unwrap_or(0),
        group_count: graph
            .get("groups")
            .and_then(|g| g.as_array())
            .map(|g| g.len())
            .unwrap_or(0),
        node_types: crate::civitai::node_type_counts(&graph),
        json: serde_json::to_string_pretty(&graph).ok()?,
    })
}

/// `withTags=true` returns the image's own tag list as `{id, name}` rows;
/// legacy payloads use plain strings. These are the auto-tags the site shows,
/// and unlike post tags they exist on almost every image.
fn image_tags_of(item: &Value) -> Vec<String> {
    let mut tags: Vec<String> = Vec::new();
    if let Some(list) = item.get("tags").and_then(|x| x.as_array()) {
        for t in list {
            let name = t
                .get("name")
                .and_then(scalar)
                .or_else(|| t.as_str().map(str::to_string));
            // Learn the name→id mapping while we have it: a tag clicked in the
            // detail card must resolve when it comes back as a filter, even if
            // the popular-feed cache never saw it.
            if let (Some(id), Some(name)) =
                (t.get("id").and_then(|n| n.as_i64()), name.as_deref())
            {
                let key = name.trim().to_lowercase();
                if !key.is_empty() {
                    if let Ok(mut cache) = tag_cache().lock() {
                        cache.entry(key).or_insert(id);
                    }
                }
            }
            merge_tag(&mut tags, name.as_deref(), 24);
        }
    }
    tags
}

/// Case-insensitive, blank-safe append with a hard cap. Image, post and model
/// tags overlap heavily, and the panel should read as one list.
fn merge_tag(tags: &mut Vec<String>, name: Option<&str>, cap: usize) {
    if tags.len() >= cap {
        return;
    }
    let Some(name) = name.map(str::trim).filter(|n| !n.is_empty()) else {
        return;
    };
    if tags.iter().any(|t| t.eq_ignore_ascii_case(name)) {
        return;
    }
    tags.push(name.to_string());
}

// ------------------------------------------------------- semantic image search

/// Allowed browsing-level bits for the Explore NSFW filter. `None` is PG,
/// `Soft` adds PG-13, `Mature` adds R and `X` adds X/XXX — the same cumulative
/// scale the feed exposes.
fn browsing_level_of(nsfw: Option<&str>) -> u64 {
    match nsfw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("soft") => 1 | 2,
        Some("mature") => 1 | 2 | 4,
        Some("x") => 1 | 2 | 4 | 8 | 16,
        _ => 1,
    }
}

fn nsfw_limit_of(nsfw: Option<&str>) -> i64 {
    match nsfw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("soft") => 2,
        Some("mature") => 4,
        Some("x") => 8,
        _ => 1,
    }
}

/// The search endpoint can clamp results to the safe levels for some viewers;
/// keep the selected filter honest by dropping anything above its cap.
fn nsfw_permits(level: i64, nsfw: Option<&str>) -> bool {
    canonical_nsfw(level) <= nsfw_limit_of(nsfw)
}

/// Lower bound for the chosen period, matching the site's search mapping
/// (`periodStart`: start of the hour minus one day/week/month/year).
fn period_cutoff(period: Option<&str>, now: DateTime<Utc>) -> Option<String> {
    let period = period?.trim();
    if period.is_empty() || period.eq_ignore_ascii_case("AllTime") {
        return None;
    }
    let base = now
        .with_minute(0)?
        .with_second(0)?
        .with_nanosecond(0)?;
    let cutoff = match period.to_ascii_lowercase().as_str() {
        "day" => base - Duration::days(1),
        "week" => base - Duration::weeks(1),
        "month" => base.checked_sub_months(Months::new(1))?,
        "year" => base.checked_sub_months(Months::new(12))?,
        _ => return None,
    };
    Some(cutoff.to_rfc3339_opts(SecondsFormat::Millis, true))
}

/// tRPC input for `semanticImageSearch.search`: every selected Explore filter
/// that the index knows about, sent together with the query. Feed sorts other
/// than Newest are applied to the returned page locally because the semantic
/// endpoint only supports relevance and `newest`.
fn semantic_search_payload(q: &ImageQuery) -> Value {
    let query: String = q
        .query
        .as_deref()
        .unwrap_or("")
        .trim()
        .chars()
        .take(500)
        .collect();
    let mut body = serde_json::Map::new();
    body.insert("query".into(), Value::String(query));
    body.insert(
        "browsingLevel".into(),
        Value::from(browsing_level_of(q.nsfw.as_deref())),
    );
    body.insert(
        "limit".into(),
        Value::from(q.limit.unwrap_or(IMAGE_LIMIT).clamp(1, 100)),
    );
    if let Some(cursor) = q
        .cursor
        .as_deref()
        .and_then(|c| c.trim().parse::<u64>().ok())
    {
        body.insert("cursor".into(), Value::from(cursor));
    }
    if q.sort.as_deref().map(str::trim) == Some("Newest") {
        body.insert("sort".into(), Value::String("newest".into()));
    }
    match q.media_type.as_deref().map(str::trim) {
        Some("image") => {
            body.insert("types".into(), json!(["image"]));
        }
        Some("video") => {
            body.insert("types".into(), json!(["video"]));
        }
        _ => {}
    }
    let base_models = multi_values(q.base_model.as_deref());
    if !base_models.is_empty() {
        body.insert("baseModels".into(), json!(base_models));
    }
    let tags: Vec<&str> = q
        .tag
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .take(20)
        .collect();
    if !tags.is_empty() {
        body.insert("tagNames".into(), json!(tags));
    }
    if let Some(username) = q
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body.insert("usernames".into(), json!([username]));
    }
    if let Some(posted_after) = period_cutoff(q.period.as_deref(), Utc::now()) {
        body.insert("postedAfter".into(), Value::String(posted_after));
    }
    // Search rows omit `meta` in the anonymous payload; ask for it anyway so
    // signed-in responses can carry prompts directly (withMeta stays harmless
    // when the endpoint ignores it, and the missing-prompt fill below covers
    // every row that still arrives without one).
    body.insert("withMeta".into(), Value::Bool(true));
    Value::Object(body)
}

fn search_stat(item: &Value, key: &str) -> i64 {
    let stats = item.get("stats").unwrap_or(&Value::Null);
    let all = format!("{key}AllTime");
    if stats.get(&all).is_some() {
        int(stats, &all)
    } else {
        int(stats, key)
    }
}

fn sort_semantic_items(items: &mut [Value], sort: Option<&str>) {
    match sort.map(str::trim).unwrap_or("") {
        "Newest" => items.sort_by(|a, b| text(b, "createdAt").cmp(&text(a, "createdAt"))),
        "Oldest" => items.sort_by(|a, b| text(a, "createdAt").cmp(&text(b, "createdAt"))),
        "Most Reactions" => {
            let reactions = |v: &Value| {
                search_stat(v, "likeCount")
                    + search_stat(v, "heartCount")
                    + search_stat(v, "laughCount")
                    + search_stat(v, "cryCount")
            };
            items.sort_by(|a, b| reactions(b).cmp(&reactions(a)));
        }
        "Most Comments" => {
            items.sort_by(|a, b| search_stat(b, "commentCount").cmp(&search_stat(a, "commentCount")));
        }
        "Most Collected" => {
            items.sort_by(|a, b| {
                search_stat(b, "collectedCount").cmp(&search_stat(a, "collectedCount"))
            });
        }
        "Random" => {
            let seed = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0);
            items.sort_by_key(|v| {
                let mut h = std::collections::hash_map::DefaultHasher::new();
                seed.hash(&mut h);
                v.get("id").and_then(Value::as_i64).unwrap_or(0).hash(&mut h);
                h.finish()
            });
        }
        _ => {}
    }
}

/// Whether the semantic-search row claims to have a positive prompt. Older
/// payloads omit the flag; only an explicit `false` lets us skip the lookup.
fn search_row_has_prompt(item: &Value) -> bool {
    if let Some(has) = item.get("hasPositivePrompt").and_then(Value::as_bool) {
        return has;
    }
    item.get("hasMeta").and_then(Value::as_bool).unwrap_or(true)
}

/// Session cache for the hover facts of semantic-search rows. The endpoint
/// returns `meta: null` even when the image has a prompt or workflow, so those
/// rows are filled from `/api/v1/images?imageId=…`; caching by id keeps paging
/// and repeated searches from asking for the same cards again.
#[derive(Clone, Default)]
struct SearchImageHint {
    prompt: String,
    workflow_nodes: Option<usize>,
}

fn search_hint_cache() -> &'static Mutex<HashMap<i64, SearchImageHint>> {
    static CACHE: OnceLock<Mutex<HashMap<i64, SearchImageHint>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_search_hint(id: i64) -> Option<SearchImageHint> {
    search_hint_cache().lock().ok()?.get(&id).cloned()
}

fn remember_search_hint(id: i64, hint: SearchImageHint) {
    if hint.prompt.trim().is_empty() && hint.workflow_nodes.is_none() {
        return;
    }
    if let Ok(mut cache) = search_hint_cache().lock() {
        cache.insert(id, hint);
    }
}

/// Pull the prompt head and workflow node count out of one
/// `/api/v1/images?imageId=` response, accepting both the wrapped
/// `meta: { id, meta: { … } }` and the flat shape.
fn search_hint_from_payload(v: &Value, id: i64) -> Option<SearchImageHint> {
    let items = v.get("items").and_then(Value::as_array)?;
    let item = items
        .iter()
        .find(|x| x.get("id").and_then(Value::as_i64) == Some(id))
        .or_else(|| items.first())?;
    let meta = meta_view(item)?;
    let prompt: String = pick(meta, &["prompt", "positivePrompt"])
        .unwrap_or_default()
        .chars()
        .take(280)
        .collect();
    let workflow_nodes = workflow_node_count(meta);
    if prompt.trim().is_empty() && workflow_nodes.is_none() {
        return None;
    }
    Some(SearchImageHint {
        prompt,
        workflow_nodes,
    })
}

fn fetch_search_hint(
    agent: &ureq::Agent,
    domain: Option<&str>,
    api_key: &str,
    id: i64,
) -> Option<SearchImageHint> {
    let path = format!("/api/v1/images?imageId={id}&withMeta=true&nsfw=X");
    let v = get_json(agent, domain, &path, api_key).ok()?;
    search_hint_from_payload(&v, id)
}

/// Fill the metadata cache for search rows that arrived without `meta`. The
/// public endpoint takes one image id per call, so a small worker pool keeps
/// a 36-card page from stalling the whole search; a failed lookup only leaves
/// that card without hover facts, never fails the page.
fn prefetch_search_hints(domain: Option<&str>, api_key: &str, ids: &[i64]) {
    if ids.is_empty() {
        return;
    }
    const WORKERS: usize = 6;
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..WORKERS.min(ids.len()) {
            scope.spawn(|| {
                let agent = agent(domain);
                loop {
                    let at = next.fetch_add(1, Ordering::Relaxed);
                    let Some(&id) = ids.get(at) else {
                        break;
                    };
                    if let Some(hint) = fetch_search_hint(&agent, domain, api_key, id) {
                        remember_search_hint(id, hint);
                    }
                }
            });
        }
    });
}

/// Search rows carry the CDN object key in `url`; the feed API returns the
/// full resizable URL, which is what the tile sizing helper expects.
fn search_image_from_value(v: &Value) -> Option<BrowseImage> {
    let mut item = v.clone();
    if let Some(uuid) = v
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|u| !u.is_empty() && !u.starts_with("http://") && !u.starts_with("https://"))
    {
        if let Some(obj) = item.as_object_mut() {
            obj.insert(
                "url".into(),
                Value::String(format!(
                    "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/{uuid}/original=true/{uuid}.jpeg"
                )),
            );
        }
    }
    image_from_value(&item)
}

/// Feed pages fetched to refill a locally thinned page ("Metadata only" /
/// "Hide already saved") before handing control back to infinite scroll.
const MAX_FILL_PAGES: usize = 6;

/// Indexed lookup of the CivitAI image ids already saved on the prompt shelf.
/// Every image imported through Explore or the import dialog carries an
/// `civitai:images:<id>` source key. The range predicate keeps the partial
/// `idx_cards_source_key` index usable (LIKE would scan the table).
fn saved_image_ids(dir: &Path) -> Result<HashSet<i64>, String> {
    let conn = crate::store::open(dir)?;
    let mut stmt = conn
        .prepare(
            "SELECT source_key FROM cards \
             WHERE source_key >= 'civitai:images:' AND source_key < 'civitai:images;'",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut ids = HashSet::new();
    for key in rows.flatten() {
        if let Some(id) = key
            .strip_prefix("civitai:images:")
            .and_then(|s| s.parse::<i64>().ok())
        {
            if id > 0 {
                ids.insert(id);
            }
        }
    }
    Ok(ids)
}

fn is_saved_image(item: &Value, saved: &HashSet<i64>) -> bool {
    item.get("id")
        .and_then(Value::as_i64)
        .is_some_and(|id| saved.contains(&id))
}

fn semantic_images_once(
    dir: &Path,
    q: &ImageQuery,
    saved: &HashSet<i64>,
) -> Result<BrowseImagePage, String> {
    let domain = q.domain.as_deref();
    let input = json!({ "json": semantic_search_payload(q) });
    let path = format!(
        "/api/trpc/semanticImageSearch.search?input={}",
        enc(&input.to_string())
    );
    let key = api_key(dir);
    let agent = semantic_agent();
    // Never retry this request without the stored key: Civitai clamps
    // signed-out search to SFW, so silently dropping auth would make a
    // Mature/X filter look like it returned nothing. Surface the auth failure.
    let v = get_trpc_json_with_retry(&agent, domain, &path, &key)?;
    let result = trpc_result_payload(&v)?;
    if !result.is_object() {
        return Err("CIVITAI_NETWORK: unexpected search response".to_string());
    }
    let meta_only = q.meta_only.unwrap_or(false);
    let hide_saved = q.hide_saved.unwrap_or(false);
    let mut items: Vec<Value> = result
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    items.retain(|item| {
        nsfw_permits(nsfw_level_of(item), q.nsfw.as_deref())
            && (!meta_only
                || item
                    .get("hasMeta")
                    .and_then(Value::as_bool)
                    .unwrap_or_else(|| has_metadata(item)))
            && (!hide_saved || !is_saved_image(item, saved))
    });
    sort_semantic_items(&mut items, q.sort.as_deref());

    // The search payload normally ships `meta: null`, so its tiles would have
    // no prompt or workflow seal on hover. Fetch the missing metadata for rows
    // that claim to have some, then reuse it when building the tiles.
    let missing: Vec<i64> = {
        let mut out = Vec::new();
        for item in &items {
            let Some(id) = item.get("id").and_then(Value::as_i64) else {
                continue;
            };
            let has_embedded = meta_view(item).is_some_and(|m| {
                pick(m, &["prompt", "positivePrompt"]).is_some()
                    || workflow_node_count(m).is_some()
            });
            let claims_meta = search_row_has_prompt(item)
                || item.get("hasMeta").and_then(Value::as_bool).unwrap_or(false);
            if !has_embedded
                && claims_meta
                && cached_search_hint(id).is_none()
                && !out.contains(&id)
            {
                out.push(id);
            }
        }
        out
    };
    prefetch_search_hints(domain, &key, &missing);

    let mut images: Vec<BrowseImage> = items
        .iter()
        .filter_map(search_image_from_value)
        .collect();
    for image in &mut images {
        let Some(hint) = cached_search_hint(image.id) else {
            continue;
        };
        if image.prompt.is_empty() {
            image.prompt = hint.prompt;
        }
        if !image.has_workflow {
            if let Some(nodes) = hint.workflow_nodes {
                image.has_workflow = true;
                image.workflow_node_count = nodes;
            }
        }
    }
    Ok(BrowseImagePage {
        items: images,
        next_cursor: result.get("nextCursor").and_then(scalar),
    })
}

fn semantic_images_page(dir: &Path, q: &ImageQuery) -> Result<BrowseImagePage, String> {
    let hide_saved = q.hide_saved.unwrap_or(false);
    // Only "Hide already saved" refills across searches: semantic search is
    // rate-limited and each extra page costs another search call. "Metadata
    // only" keeps its single request and returns whatever survived.
    if !hide_saved {
        return semantic_images_once(dir, q, &HashSet::new());
    }
    let saved = saved_image_ids(dir).unwrap_or_default();
    let limit = q.limit.unwrap_or(IMAGE_LIMIT).clamp(1, 100) as usize;
    let target = (limit / 2).max(1);
    let mut query = q.clone();
    let mut combined: Vec<BrowseImage> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    let mut next_cursor: Option<String> = None;
    for attempt in 0..MAX_FILL_PAGES {
        let page = semantic_images_once(dir, &query, &saved)?;
        let BrowseImagePage {
            items,
            next_cursor: page_cursor,
        } = page;
        for image in items {
            if seen.insert(image.id) {
                combined.push(image);
            }
        }
        next_cursor = page_cursor;
        if next_cursor.is_none() || combined.len() >= target || attempt + 1 >= MAX_FILL_PAGES {
            break;
        }
        let Some(cursor) = next_cursor.clone() else {
            break;
        };
        if query.cursor.as_deref() == Some(cursor.as_str()) {
            break;
        }
        query.cursor = Some(cursor);
    }
    Ok(BrowseImagePage {
        items: combined,
        next_cursor,
    })
}

/// `modelVersionId` is the public image feed's filter for one version's
/// gallery; it is a numeric id, so it needs no escaping.
fn model_version_filter(params: &mut Vec<String>, id: Option<i64>) {
    if let Some(version_id) = id {
        params.push(format!("modelVersionId={version_id}"));
    }
}

fn images_page(dir: &Path, q: &ImageQuery) -> Result<BrowseImagePage, String> {
    if q.query
        .as_deref()
        .map(str::trim)
        .is_some_and(|query| !query.is_empty())
    {
        return semantic_images_page(dir, q);
    }
    let domain = q.domain.as_deref();
    let limit = q.limit.unwrap_or(IMAGE_LIMIT).clamp(1, 100);
    // "Metadata only" drops rows without meta after the fetch, so ask for a
    // full page and let the local filter thin it down; the cursor still
    // advances past everything fetched.
    let meta_only = q.meta_only.unwrap_or(false);
    let hide_saved = q.hide_saved.unwrap_or(false);
    let saved = if hide_saved {
        saved_image_ids(dir).unwrap_or_default()
    } else {
        HashSet::new()
    };
    // Without hide_saved, "Metadata only" keeps its one oversized request
    // (100 rows) instead of paying for several paged requests. With
    // hide_saved, pages stay at the normal size and the loop below refills.
    let api_limit = if meta_only && !hide_saved { 100 } else { limit };
    let mut params = vec![format!("limit={api_limit}"), "withMeta=true".to_string()];
    param(&mut params, "sort", q.sort.as_deref());
    param(&mut params, "period", q.period.as_deref());
    param(&mut params, "nsfw", q.nsfw.as_deref());
    multi_param(&mut params, "baseModels", q.base_model.as_deref());
    param(&mut params, "type", q.media_type.as_deref());
    let requested_tags: Vec<&str> = q
        .tag
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .collect();
    if !requested_tags.is_empty() {
        // A restored filter may be used before the picker ever opened.
        let _ = image_tag_names(dir, domain);
    }
    let tag_ids: Vec<String> = requested_tags
        .iter()
        .filter_map(|t| tag_id(t).map(|id| id.to_string()))
        .collect();
    // If a tag cannot be resolved, showing an unfiltered feed would be worse
    // than showing nothing; only apply the filter when every tag resolved.
    if !requested_tags.is_empty() && tag_ids.len() == requested_tags.len() {
        // The docs define comma-separated ids as "must carry all of them".
        params.push(format!("tags={}", tag_ids.join(",")));
    }
    param(&mut params, "username", q.username.as_deref());
    model_version_filter(&mut params, q.model_version_id);

    // A page thinned by "Hide already saved" can come back sparse (or empty)
    // when many saved rows sit on top of the feed. Keep walking cursors only
    // while the page is thin, capped so a pathological filter cannot spam
    // Civitai. "Metadata only" alone stays a single oversized request.
    let target = (limit as usize / 2).max(1);
    let max_attempts = if hide_saved { MAX_FILL_PAGES } else { 1 };
    let agent = agent(domain);
    let key = api_key(dir);
    let mut cursor = q.cursor.clone();
    let mut next_cursor: Option<String> = None;
    let mut out: Vec<BrowseImage> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    for attempt in 0..max_attempts {
        let mut page_params = params.clone();
        param(&mut page_params, "cursor", cursor.as_deref());
        let path = format!("/api/v1/images?{}", page_params.join("&"));
        let v = get_json(&agent, domain, &path, &key)?;
        if let Some(raw) = v.get("items").and_then(|x| x.as_array()) {
            for item in raw {
                if meta_only && !has_metadata(item) {
                    continue;
                }
                let Some(image) = image_from_value(item) else {
                    continue;
                };
                if hide_saved && saved.contains(&image.id) {
                    continue;
                }
                if seen.insert(image.id) {
                    out.push(image);
                }
            }
        }
        next_cursor = v.pointer("/metadata/nextCursor").and_then(scalar);
        if next_cursor.is_none() || out.len() >= target || attempt + 1 >= max_attempts {
            break;
        }
        let Some(next) = next_cursor.clone() else {
            break;
        };
        if cursor.as_deref() == Some(next.as_str()) {
            break;
        }
        cursor = Some(next);
    }
    Ok(BrowseImagePage {
        items: out,
        next_cursor,
    })
}

/// Image ids for the account's daily auto-reaction run: the day's most
/// collected posts across every rating (the same feed as
/// `Most Collected · Today · Everything` in Explore).
pub fn auto_react_image_ids(
    dir: &Path,
    domain: Option<&str>,
    limit: u32,
) -> Result<Vec<i64>, String> {
    let query = auto_react_query(domain, limit);
    Ok(images_page(dir, &query)?
        .items
        .into_iter()
        .map(|image| image.id)
        .collect())
}

/// The feed the daily run reacts to. Kept separate so the exact enum values
/// (`Day`, not the "Today" label) can be checked without a network call.
fn auto_react_query(domain: Option<&str>, limit: u32) -> ImageQuery {
    ImageQuery {
        limit: Some(limit.clamp(1, 100)),
        sort: Some("Most Collected".to_string()),
        // The API enum is `Day`; Explore's period dropdown labels it "Today".
        period: Some("Day".to_string()),
        nsfw: Some("X".to_string()),
        domain: domain.map(str::to_string),
        ..ImageQuery::default()
    }
}

/// Civitai's own resource list prints the parent model's title first and the
/// version title underneath ("Krea 2 NSFW V5" / "v3"). The version endpoint
/// carries both, plus the model id the page link needs.
fn version_titles(v: &Value) -> (Option<i64>, String, String) {
    let model = v.get("model").unwrap_or(&Value::Null);
    let model_id = int_opt(v, "modelId").or_else(|| int_opt(model, "id"));
    (model_id, text(model, "name"), text(v, "name"))
}

/// Fill a resource row from the resolved version endpoint. Legacy rows may
/// carry only the version title ("v3"); when that matches the resolved version
/// title, promote the parent model's title to the primary line.
fn apply_version_titles(
    r: &mut BrowseResource,
    model_id: Option<i64>,
    model_name: &str,
    ver_name: &str,
) {
    if r.model_id.is_none() {
        r.model_id = model_id;
    }
    if r.name.is_empty() {
        if !model_name.is_empty() {
            r.name = model_name.to_string();
        } else if !ver_name.is_empty() {
            r.name = ver_name.to_string();
            r.version_name.clear();
        }
    } else if !model_name.is_empty() && r.name.eq_ignore_ascii_case(ver_name) {
        r.name = model_name.to_string();
    }
    if r.version_name.is_empty()
        && !ver_name.is_empty()
        && !ver_name.eq_ignore_ascii_case(&r.name)
    {
        r.version_name = ver_name.to_string();
    }
}

/// New Civitai metadata stores only `modelVersionId` for each resource (or a
/// version title without its model), so the detail panel would otherwise show
/// a bare `#123` or just "v3". Resolve those ids through the public API; a
/// failed lookup just keeps what the metadata gave us. When the post itself
/// has no tags, also collect the tags of the models used.
fn enrich_resources(
    agent: &ureq::Agent,
    domain: Option<&str>,
    api_key: &str,
    resources: &mut [BrowseResource],
    with_tags: bool,
) -> Vec<String> {
    let mut ids: Vec<i64> = Vec::new();
    for r in resources.iter() {
        if let Some(id) = r.model_version_id {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }

    let mut model_ids: Vec<i64> = Vec::new();
    let mut tags: Vec<String> = Vec::new();
    // One image can carry a long tail of resources; keep a detail open quick.
    for id in ids.into_iter().take(12) {
        let Ok(v) = get_json(
            agent,
            domain,
            &format!("/api/v1/model-versions/{id}"),
            api_key,
        ) else {
            continue;
        };
        let (model_id, model_name, ver_name) = version_titles(&v);
        for r in resources.iter_mut() {
            if r.model_version_id == Some(id) {
                apply_version_titles(r, model_id, &model_name, &ver_name);
            }
        }
        if with_tags {
            if let Some(mid) = model_id {
                if !model_ids.contains(&mid) {
                    model_ids.push(mid);
                }
            }
        }
    }

    if with_tags {
        for mid in model_ids.into_iter().take(8) {
            let Ok(m) = get_json(agent, domain, &format!("/api/v1/models/{mid}"), api_key) else {
                continue;
            };
            let Some(list) = m.get("tags").and_then(|x| x.as_array()) else {
                continue;
            };
            for t in list.iter().take(12) {
                let name = t
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| t.get("name").and_then(scalar));
                if let Some(name) = name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                    if !tags.iter().any(|x| x.eq_ignore_ascii_case(&name)) {
                        tags.push(name);
                    }
                }
            }
        }
    }
    tags.truncate(16);
    tags
}

fn image_detail(dir: &Path, id: i64, domain: Option<&str>) -> Result<BrowseImageDetail, String> {
    // `withTags=true` is what makes the card's tag list real: the image feed
    // omits tags otherwise, and post tags are empty on most uploads.
    let path = format!("/api/v1/images?imageId={id}&withMeta=true&nsfw=X&withTags=true");
    let agent = agent(domain);
    let key = api_key(dir);
    let v = get_json(&agent, domain, &path, &key)?;
    let item = v
        .get("items")
        .and_then(|x| x.as_array())
        .and_then(|a| a.first())
        .ok_or_else(|| "CIVITAI_NOT_FOUND".to_string())?;
    let image = image_from_value(item).ok_or_else(|| "CIVITAI_NOT_FOUND".to_string())?;
    let meta = meta_view(item).unwrap_or(&Value::Null);

    let prompt = pick(meta, &["prompt", "positivePrompt"]).unwrap_or_default();
    let negative_prompt = pick(
        meta,
        &[
            "negativePrompt",
            "negative_prompt",
            "Negative prompt",
            "negative",
            "uc",
        ],
    )
    .unwrap_or_default();

    // The image's own auto-tags lead; the uploader's post tags and the tags of
    // the models used fill in when the auto-tagger had little to say.
    let mut tags = image_tags_of(item);
    if let Some(pid) = image.post_id {
        if let Ok(post) = get_json(&agent, domain, &format!("/api/v1/posts/{pid}"), &key) {
            if let Some(list) = post.get("tags").and_then(|x| x.as_array()) {
                for t in list {
                    merge_tag(&mut tags, t.get("name").and_then(scalar).as_deref(), 24);
                }
            }
        }
    }

    let mut resources = resources_of(meta);
    let model_tags = enrich_resources(&agent, domain, &key, &mut resources, tags.is_empty());
    for name in model_tags {
        merge_tag(&mut tags, Some(&name), 24);
    }

    Ok(BrowseImageDetail {
        page_url: format!("{}/images/{id}", host(domain)),
        post_url: image
            .post_id
            .map(|pid| format!("{}/posts/{pid}", host(domain))),
        workflow: workflow_of(meta),
        image,
        prompt,
        negative_prompt,
        resources,
        tags,
        params: params_of(meta),
    })
}

fn models_page(dir: &Path, q: &ModelQuery) -> Result<BrowseModelPage, String> {
    let domain = q.domain.as_deref();
    let limit = q.limit.unwrap_or(MODEL_LIMIT).clamp(1, 100);
    let mut params = vec![format!("limit={limit}")];
    param(&mut params, "sort", q.sort.as_deref());
    param(&mut params, "period", q.period.as_deref());
    // The models endpoint takes a boolean, not a level. Soft sits with the SFW
    // catalogue because the API cannot express it; the detail panel can still
    // open a mature model by id.
    let nsfw = match q.nsfw.as_deref() {
        Some("Mature") | Some("X") => Some("true"),
        Some("None") | Some("Soft") => Some("false"),
        Some(v) if v.eq_ignore_ascii_case("true") => Some("true"),
        Some(v) if v.eq_ignore_ascii_case("false") => Some("false"),
        _ => None,
    };
    param(&mut params, "nsfw", nsfw);
    multi_param(&mut params, "baseModels", q.base_model.as_deref());
    multi_param(&mut params, "types", q.model_type.as_deref());
    param(&mut params, "query", q.query.as_deref());
    // `/models` accepts one tag at a time; use the first for the request and
    // narrow the page locally when several are selected.
    let tags: Vec<String> = q
        .tag
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_lowercase)
        .collect();
    param(&mut params, "tag", tags.first().map(String::as_str));
    param(&mut params, "checkpointType", q.checkpoint_type.as_deref());
    flag(&mut params, "supportsGeneration", q.supports_generation);
    flag(&mut params, "fromPlatform", q.from_platform);
    flag(&mut params, "earlyAccess", q.early_access);
    param(&mut params, "cursor", q.cursor.as_deref());
    let path = format!("/api/v1/models?{}", params.join("&"));
    let v = get_json(&agent(domain), domain, &path, &api_key(dir))?;
    let mut items: Vec<BrowseModel> = v
        .get("items")
        .and_then(|x| x.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|m| model_from_value(m, host(domain)))
                .collect()
        })
        .unwrap_or_default();
    if tags.len() > 1 {
        items.retain(|m| {
            tags.iter().all(|tag| {
                m.tags
                    .iter()
                    .any(|model_tag| model_tag.eq_ignore_ascii_case(tag))
            })
        });
    }
    Ok(BrowseModelPage {
        items,
        next_cursor: v.pointer("/metadata/nextCursor").and_then(scalar),
    })
}

/// Creator-charged download access. The public REST payload only says whether
/// a version is paid; the Buzz price and any running sale live in the site's
/// tRPC payload under `paidAccess.terms` / `paidAccess.sale`.
pub(crate) fn paid_access_of(meta: Option<&Value>) -> Option<BrowsePaidAccess> {
    let access = meta?
        .get("paidAccess")
        .filter(|v| v.is_object())?;
    let terms = access.get("terms").filter(|v| v.is_object());
    let sale = access.get("sale").filter(|v| v.is_object());
    let price_of = |t: &Value| {
        t.get("download")
            .and_then(|d| int_opt(d, "price"))
            .filter(|p| *p > 0)
    };
    let price = terms
        .and_then(price_of)
        .or_else(|| sale.and_then(|s| s.get("buyerTerms")).and_then(price_of))?;
    let list_price = sale
        .and_then(|s| s.get("listTerms"))
        .and_then(price_of)
        .filter(|p| *p > price);
    let discount_percent = sale.and_then(|s| {
        // Only percent sales can print a "−N%" label; fixed-amount sales
        // still show the struck list price.
        if text(s, "discountType").eq_ignore_ascii_case("Percent") {
            int_opt(s, "discountAmount").filter(|d| *d > 0 && *d < 100)
        } else {
            None
        }
    });
    let sale_ends_at = sale
        .and_then(|s| s.get("endsAt"))
        .and_then(scalar)
        .unwrap_or_default();
    let ends_at = access
        .get("endsAt")
        .and_then(scalar)
        .unwrap_or_default();
    Some(BrowsePaidAccess {
        price,
        list_price,
        discount_percent,
        sale_ends_at,
        ends_at,
    })
}

/// One entry of a model's version list: the metadata the modal's version
/// switcher needs (base model, file summary, changelog) plus preview images
/// and the training/usage facts from the site's own model payload that the
/// public REST response omits.
fn file_from_value(version_id: i64, f: &Value) -> Option<BrowseModelFile> {
    let id = int_opt(f, "id")?;
    let name = {
        let name = text(f, "name");
        if name.is_empty() {
            text(f, "overrideName")
        } else {
            name
        }
    };
    let size_kb = num(f, "sizeKB").filter(|n| *n > 0.0);
    let format = f
        .pointer("/metadata/format")
        .and_then(scalar)
        .unwrap_or_default();
    let raw_type = text(f, "type");
    let file_type = if raw_type.is_empty() {
        "Model".to_string()
    } else {
        raw_type
    };
    let raw_url = text(f, "downloadUrl");
    let download_url = if raw_url.is_empty() {
        format!("https://civitai.com/api/download/models/{version_id}?fileId={id}")
    } else {
        raw_url
    };
    let primary = f
        .get("primary")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Some(BrowseModelFile {
        id,
        name,
        size_kb,
        format,
        file_type,
        primary,
        download_url,
    })
}

fn version_from_value(ver: &Value, meta: Option<&Value>) -> BrowseModelVersion {
    let files = ver.get("files").and_then(|x| x.as_array());
    let version_id = int(ver, "id");
    let mut model_files: Vec<BrowseModelFile> = Vec::new();
    if let Some(list) = files {
        for f in list {
            if let Some(file) = file_from_value(version_id, f) {
                if !model_files.iter().any(|existing| existing.id == file.id) {
                    model_files.push(file);
                }
            }
        }
    }
    // Keep the uploader's order inside each group, but always lead with the
    // primary file so the default choice sits at the top of the picker.
    model_files.sort_by_key(|file| !file.primary);
    let primary = files.and_then(|list| {
        list.iter()
            .find(|f| f.get("primary").and_then(Value::as_bool).unwrap_or(false))
            .or_else(|| list.first())
    });
    let size_kb = primary.and_then(|f| num(f, "sizeKB")).filter(|n| *n > 0.0);
    let format = primary
        .and_then(|f| f.pointer("/metadata/format"))
        .and_then(scalar)
        .unwrap_or_default();
    let file_id = primary.and_then(|f| int_opt(f, "id"));
    let file_name = primary
        .map(|f| {
            let name = text(f, "name");
            if name.is_empty() {
                text(f, "overrideName")
            } else {
                name
            }
        })
        .unwrap_or_default();
    let download_url = primary
        .map(|f| text(f, "downloadUrl"))
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| match file_id {
            Some(fid) => format!("https://civitai.com/api/download/models/{version_id}?fileId={fid}"),
            None => String::new(),
        });
    let description = strip_html(&text(ver, "description"));
    // The tRPC payload carries the number the site prints, including legacy
    // rows that only stored it under trainingDetails.params.
    let positive = |n: Option<i64>| n.filter(|v| *v > 0);
    let training_steps = meta.and_then(|m| {
        positive(int_opt(m, "steps").or_else(|| {
            m.pointer("/trainingDetails/params/steps")
                .and_then(Value::as_i64)
        }))
    });
    let training_epochs = meta.and_then(|m| {
        positive(int_opt(m, "epochs").or_else(|| {
            m.pointer("/trainingDetails/params/epochs")
                .and_then(Value::as_i64)
        }))
    });
    let usage_tips = meta
        .map(crate::civitai::usage_tip_entries)
        .unwrap_or_default()
        .into_iter()
        .map(|(k, v)| MetaItem { k, v })
        .collect();
    // Keep the uploader's own order: it is the sequence the model page
    // carousel shows, and the frontend still applies the content filter.
    let images: Vec<BrowseImage> = ver
        .get("images")
        .and_then(|x| x.as_array())
        .map(|a| a.iter().collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .filter_map(image_from_value)
        .take(24)
        .collect();
    BrowseModelVersion {
        id: int(ver, "id"),
        name: text(ver, "name"),
        base_model: text(ver, "baseModel"),
        published_at: text(ver, "publishedAt"),
        downloads: ver
            .pointer("/stats/downloadCount")
            .and_then(|n| n.as_i64())
            .unwrap_or(0),
        likes: ver
            .pointer("/stats/thumbsUpCount")
            .and_then(|n| n.as_i64())
            .unwrap_or(0),
        size_kb,
        format,
        file_id,
        file_name,
        download_url,
        files: model_files,
        description: description.chars().take(1200).collect(),
        paid_access: paid_access_of(meta),
        training_steps,
        training_epochs,
        usage_tips,
        images,
    }
}

fn model_detail(dir: &Path, id: i64, domain: Option<&str>) -> Result<BrowseModelDetail, String> {
    let key = api_key(dir);
    let path = format!("/api/v1/models/{id}");
    // The public REST response has no steps/settings; enrich it with the
    // site's own model payload. Fetch both in parallel so the modal's first
    // paint never waits for the tRPC round-trip; a tRPC failure only drops
    // the training/usage facts, never the model itself.
    let (rest, meta) = std::thread::scope(|scope| {
        let trpc_key = key.as_str();
        let task = scope.spawn(move || fetch_model_trpc_for(id, trpc_key, domain).ok());
        let rest = get_json(&agent(domain), domain, &path, &key);
        let meta = task.join().unwrap_or(None);
        (rest, meta)
    });
    let v = rest?;
    let model =
        model_from_value(&v, host(domain)).ok_or_else(|| "CIVITAI_NOT_FOUND".to_string())?;
    let description = strip_html(&text(&v, "description"));
    let mut versions: Vec<BrowseModelVersion> = Vec::new();
    let mut gallery: Vec<BrowseImage> = Vec::new();
    if let Some(list) = v.get("modelVersions").and_then(|x| x.as_array()) {
        for ver in list {
            let trpc_ver = meta
                .as_ref()
                .and_then(|d| crate::civitai::trpc_version(d, ver));
            let version = version_from_value(ver, trpc_ver);
            // The detail gallery is a strip of the version's own renders; cap
            // it so a model with 200 samples does not blow up the payload.
            for img in version.images.iter().take(6) {
                if gallery.len() < 18 && !gallery.iter().any(|g| g.id == img.id) {
                    gallery.push(img.clone());
                }
            }
            versions.push(version);
        }
    }
    Ok(BrowseModelDetail {
        model,
        description: description.chars().take(MAX_DESCRIPTION).collect(),
        versions,
        gallery,
    })
}

fn enums(dir: &Path, domain: Option<&str>) -> Result<BrowseEnums, String> {
    let v = get_json(&agent(domain), domain, "/api/v1/enums", &api_key(dir))?;
    let list = |key: &str| -> Vec<String> {
        v.get(key)
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(scalar).collect())
            .unwrap_or_default()
    };
    let mut base_models = list("ActiveBaseModel");
    if base_models.is_empty() {
        base_models = list("BaseModel");
    }
    // The API order is historical; surface the families people actually
    // filter by first, then keep the rest alphabetical.
    let popular = [
        "SDXL 1.0",
        "SD 1.5",
        "Flux.1 D",
        "Flux.1 S",
        "Pony",
        "Illustrious",
        "NoobAI",
        "SD 2.1",
    ];
    base_models.sort_by_key(|m| {
        let at = popular.iter().position(|p| p == m);
        (
            at.is_none() as u8,
            at.unwrap_or(usize::MAX),
            m.to_lowercase(),
        )
    });
    let model_types = list("ModelType");
    Ok(BrowseEnums {
        model_types,
        base_models,
        image_sorts: vec![
            "Most Reactions".into(),
            "Most Comments".into(),
            "Most Collected".into(),
            "Newest".into(),
            "Oldest".into(),
            "Random".into(),
        ],
        model_sorts: vec![
            "Highest Rated".into(),
            "Most Downloaded".into(),
            "Most Liked".into(),
            "Most Discussed".into(),
            "Most Collected".into(),
            "Most Images".into(),
            "Newest".into(),
            "Oldest".into(),
        ],
        periods: vec![
            "AllTime".into(),
            "Year".into(),
            "Month".into(),
            "Week".into(),
            "Day".into(),
        ],
        // The public API rejects "Standard"; these are the two it accepts.
        checkpoint_types: vec!["Trained".into(), "Merge".into()],
        nsfw_levels: vec!["None".into(), "Soft".into(), "Mature".into(), "X".into()],
    })
}

/// Tag autocomplete for the model filter. The endpoint returns names only
/// (`{ name, link }`), which is exactly what `/models?tag=` wants.
fn tags(dir: &Path, query: Option<&str>, domain: Option<&str>) -> Result<Vec<String>, String> {
    let mut params = vec!["limit=40".to_string()];
    param(&mut params, "query", query);
    let path = format!("/api/v1/tags?{}", params.join("&"));
    let v = get_json(&agent(domain), domain, &path, &api_key(dir))?;
    let mut out: Vec<String> = Vec::new();
    if let Some(list) = v.get("items").and_then(|x| x.as_array()) {
        for t in list {
            if let Some(name) = t.get("name").and_then(scalar) {
                // The catalogue has a few zero-width-space variants; keep the
                // list clean and de-duplicated.
                let name: String = name
                    .chars()
                    .filter(|c| *c != '\u{200b}' && *c != '\u{200c}' && *c != '\u{200d}')
                    .collect();
                let name = name.trim().to_string();
                if !name.is_empty() && !out.iter().any(|n| n.eq_ignore_ascii_case(&name)) {
                    out.push(name);
                }
            }
        }
    }
    Ok(out)
}

/// Image tags use a different vocabulary from model tags. The public API only
/// exposes them on image rows (`withTags=true`), so build a name→id cache from
/// a couple of popular feeds and reuse it for both the picker and the filter.
fn image_tag_names(dir: &Path, domain: Option<&str>) -> Result<Vec<String>, String> {
    static CACHE: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    let store = CACHE.get_or_init(|| Mutex::new(Vec::new()));
    if let Ok(names) = store.lock() {
        if !names.is_empty() {
            return Ok(names.clone());
        }
    }

    let key = api_key(dir);
    let mut counts: HashMap<String, (i64, i64)> = HashMap::new();
    for sort in ["Most Reactions", "Most Collected"] {
        let path = format!(
            "/api/v1/images?limit=200&sort={}&withTags=true&nsfw=X",
            enc(sort)
        );
        let Ok(v) = get_json(&agent(domain), domain, &path, &key) else {
            continue;
        };
        let Some(items) = v.get("items").and_then(|x| x.as_array()) else {
            continue;
        };
        for item in items {
            let Some(tags) = item.get("tags").and_then(|x| x.as_array()) else {
                continue;
            };
            for t in tags {
                let Some(id) = t.get("id").and_then(|n| n.as_i64()) else {
                    continue;
                };
                let name = text(t, "name").trim().to_lowercase();
                if name.is_empty() {
                    continue;
                }
                counts.entry(name).or_insert((id, 0)).1 += 1;
            }
        }
    }

    if let Ok(mut cache) = tag_cache().lock() {
        for (name, (id, _)) in counts.iter() {
            cache.insert(name.clone(), *id);
        }
    }
    let mut ranked: Vec<(String, i64)> = counts
        .into_iter()
        .map(|(name, (_, count))| (name, count))
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let names: Vec<String> = ranked.into_iter().map(|(name, _)| name).collect();
    if let Ok(mut cache) = store.lock() {
        *cache = names.clone();
    }
    Ok(names)
}

fn image_tags(
    dir: &Path,
    query: Option<&str>,
    domain: Option<&str>,
) -> Result<Vec<String>, String> {
    let names = image_tag_names(dir, domain)?;
    let q = query.unwrap_or("").trim().to_lowercase();
    Ok(names
        .into_iter()
        .filter(|name| q.is_empty() || name.contains(&q))
        .take(40)
        .collect())
}

// ---------------------------------------------------------------- user profile

const CIVITAI_CDN: &str = "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA";

/// Profile avatars arrive as the CDN object key; the site renders them through
/// the resizing endpoint. Full URLs are passed through untouched.
fn profile_avatar_url(picture: &Value) -> String {
    let raw = text(picture, "url");
    if raw.is_empty() {
        return String::new();
    }
    if raw.starts_with("http://") || raw.starts_with("https://") {
        return raw;
    }
    let name = text(picture, "name");
    let stem = name
        .rsplit('/')
        .next()
        .unwrap_or(&name)
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or(&name);
    let file = if stem.is_empty() { "avatar" } else { stem };
    format!("{CIVITAI_CDN}/{raw}/width=450,original=false,optimized=true/{file}.jpeg")
}

fn badge_image_url(raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return String::new();
    }
    if raw.starts_with("http://") || raw.starts_with("https://") {
        return raw.to_string();
    }
    format!("{CIVITAI_CDN}/{raw}/width=96,optimized=true/{raw}.jpeg")
}

fn user_profile_from_value(
    username: &str,
    v: &Value,
    domain: Option<&str>,
) -> BrowseUserProfile {
    let canonical = text(v, "username");
    let username = if canonical.is_empty() {
        username.trim().to_string()
    } else {
        canonical
    };
    let avatar_url = v
        .get("profilePicture")
        .map(profile_avatar_url)
        .unwrap_or_default();
    let bio = v
        .pointer("/profile/bio")
        .and_then(Value::as_str)
        .or_else(|| v.pointer("/profile/sfwBio").and_then(Value::as_str))
        .map(strip_html)
        .unwrap_or_default();
    let stats = v.get("stats").cloned().unwrap_or(Value::Null);
    let mut badges: Vec<BrowseUserBadge> = v
        .get("cosmetics")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    let cosmetic = row.get("cosmetic")?;
                    if cosmetic.get("type").and_then(Value::as_str) != Some("Badge") {
                        return None;
                    }
                    let image_url = cosmetic
                        .pointer("/data/url")
                        .and_then(Value::as_str)
                        .map(badge_image_url)
                        .unwrap_or_default();
                    Some(BrowseUserBadge {
                        name: text(cosmetic, "name"),
                        description: text(cosmetic, "description"),
                        image_url,
                        equipped: row.get("equippedAt").is_some_and(|t| !t.is_null()),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    // Keep the badge shown beside the username first, then the rest in the
    // order the profile lists them.
    badges.sort_by_key(|badge| !badge.equipped);
    let page_url = format!("{}/user/{}", host(domain), enc(&username));
    BrowseUserProfile {
        id: int(v, "id"),
        username,
        avatar_url,
        created_at: text(v, "createdAt"),
        bio,
        stats: BrowseUserStats {
            followers: int(&stats, "followerCountAllTime"),
            likes: int(&stats, "thumbsUpCountAllTime"),
            downloads: int(&stats, "downloadCountAllTime"),
            reactions: int(&stats, "reactionCountAllTime"),
            uploads: int(&stats, "uploadCountAllTime"),
        },
        badges,
        page_url,
    }
}

fn user_profile(domain: Option<&str>, username: &str) -> Result<BrowseUserProfile, String> {
    let username = username.trim();
    if username.is_empty() {
        return Err("CIVITAI_NOT_FOUND".to_string());
    }
    let input = json!({ "json": { "username": username } });
    let path = format!(
        "/api/trpc/userProfile.get?input={}",
        enc(&input.to_string())
    );
    let agent = semantic_agent();
    let envelope = get_trpc_json_with_retry(&agent, domain, &path, "")?;
    let payload = trpc_result_payload(&envelope)?;
    Ok(user_profile_from_value(username, &payload, domain))
}

/// Avatar URL for a username through the site's profile endpoint. The public
/// `/api/v1/users` lookup reports `avatarUrl: null` for accounts whose picture
/// only lives in `userProfile.get` (`profilePicture`), so this is the reliable
/// fallback for the signed-in account snapshot.
pub(crate) fn user_avatar_for(domain: Option<&str>, username: &str) -> String {
    user_profile(domain, username)
        .map(|profile| profile.avatar_url)
        .unwrap_or_default()
}

// ---------------------------------------------------------------- tauri

#[tauri::command]
pub async fn civitai_browse_user(
    username: String,
    domain: Option<String>,
) -> Result<BrowseUserProfile, String> {
    let handle = tauri::async_runtime::spawn_blocking(move || {
        user_profile(domain.as_deref(), &username)
    });
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

#[tauri::command]
pub async fn civitai_browse_images(
    state: tauri::State<'_, crate::AppState>,
    query: ImageQuery,
) -> Result<BrowseImagePage, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || images_page(&dir, &query));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

#[tauri::command]
pub async fn civitai_browse_image(
    state: tauri::State<'_, crate::AppState>,
    id: i64,
    domain: Option<String>,
) -> Result<BrowseImageDetail, String> {
    let dir = state.dir.clone();
    let handle =
        tauri::async_runtime::spawn_blocking(move || image_detail(&dir, id, domain.as_deref()));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

#[tauri::command]
pub async fn civitai_browse_models(
    state: tauri::State<'_, crate::AppState>,
    query: ModelQuery,
) -> Result<BrowseModelPage, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || models_page(&dir, &query));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

#[tauri::command]
pub async fn civitai_browse_model(
    state: tauri::State<'_, crate::AppState>,
    id: i64,
    domain: Option<String>,
) -> Result<BrowseModelDetail, String> {
    let dir = state.dir.clone();
    let handle =
        tauri::async_runtime::spawn_blocking(move || model_detail(&dir, id, domain.as_deref()));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

#[tauri::command]
pub async fn civitai_browse_enums(
    state: tauri::State<'_, crate::AppState>,
    domain: Option<String>,
) -> Result<BrowseEnums, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || enums(&dir, domain.as_deref()));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

#[tauri::command]
pub async fn civitai_browse_tags(
    state: tauri::State<'_, crate::AppState>,
    query: Option<String>,
    domain: Option<String>,
) -> Result<Vec<String>, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || {
        tags(&dir, query.as_deref(), domain.as_deref())
    });
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

#[tauri::command]
pub async fn civitai_browse_image_tags(
    state: tauri::State<'_, crate::AppState>,
    query: Option<String>,
    domain: Option<String>,
) -> Result<Vec<String>, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || {
        image_tags(&dir, query.as_deref(), domain.as_deref())
    });
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn semantic_payload_carries_the_selected_filters() {
        let q = ImageQuery {
            query: Some("  woman  ".into()),
            sort: Some("Newest".into()),
            period: Some("Month".into()),
            nsfw: Some("Mature".into()),
            base_model: Some("SDXL 1.0".into()),
            tag: Some("anime, portrait".into()),
            media_type: Some("image".into()),
            meta_only: Some(true),
            cursor: Some("36".into()),
            limit: Some(36),
            domain: Some("red".into()),
            ..ImageQuery::default()
        };
        let p = semantic_search_payload(&q);
        assert_eq!(p["query"], "woman");
        assert_eq!(p["browsingLevel"], 7);
        assert_eq!(p["limit"], 36);
        assert_eq!(p["cursor"], 36);
        assert_eq!(p["sort"], "newest");
        assert_eq!(p["types"], json!(["image"]));
        assert_eq!(p["baseModels"], json!(["SDXL 1.0"]));
        assert_eq!(p["tagNames"], json!(["anime", "portrait"]));
        assert_eq!(p["withMeta"], true);
        assert!(p["postedAfter"].as_str().unwrap().ends_with('Z'));
    }

    #[test]
    fn stats_carry_all_four_reactions_and_buzz_tips() {
        let feed = json!({
            "stats": {
                "likeCount": 10,
                "heartCount": 4,
                "laughCount": 3,
                "cryCount": 2,
                "commentCount": 1,
                "tippedAmountCount": 42
            }
        });
        let stats = stats_of(&feed);
        assert_eq!(stats.likes, 10);
        assert_eq!(stats.hearts, 4);
        assert_eq!(stats.laughs, 3);
        assert_eq!(stats.cries, 2);
        assert_eq!(stats.comments, 1);
        assert_eq!(stats.buzz, 42);
        // Search rows carry the AllTime variants.
        let search = json!({
            "stats": { "likeCountAllTime": 7, "laughCountAllTime": 5, "cryCountAllTime": 6 }
        });
        let stats = stats_of(&search);
        assert_eq!(stats.likes, 7);
        assert_eq!(stats.laughs, 5);
        assert_eq!(stats.cries, 6);
    }

    #[test]
    fn model_version_filter_is_emitted_only_when_selected() {
        let mut params = Vec::new();
        model_version_filter(&mut params, None);
        assert!(params.is_empty());
        model_version_filter(&mut params, Some(3501136));
        assert_eq!(params, vec!["modelVersionId=3501136"]);
    }

    #[test]
    fn multi_filters_become_repeated_query_keys() {
        let mut params = Vec::new();
        multi_param(&mut params, "baseModels", Some("SDXL 1.0, Flux.1 D"));
        multi_param(&mut params, "types", Some("Checkpoint, LORA"));
        assert_eq!(
            params,
            vec![
                "baseModels=SDXL%201.0",
                "baseModels=Flux.1%20D",
                "types=Checkpoint",
                "types=LORA"
            ]
        );
        let mut empty = Vec::new();
        multi_param(&mut empty, "baseModels", Some(" , "));
        assert!(empty.is_empty());

        let q = ImageQuery {
            query: Some("red".into()),
            base_model: Some("SDXL 1.0,Flux.1 D".into()),
            ..ImageQuery::default()
        };
        assert_eq!(
            semantic_search_payload(&q)["baseModels"],
            json!(["SDXL 1.0", "Flux.1 D"])
        );
    }

    #[test]
    fn model_versions_summarise_their_primary_file() {
        let ver = json!({
            "id": 3501136,
            "name": "V7 BF16",
            "baseModel": "Flux.1 D",
            "publishedAt": "2025-01-01T00:00:00Z",
            "description": "<p>Better at handling <b>character</b> LoRA</p>",
            "stats": { "downloadCount": 120, "thumbsUpCount": 9 },
            "files": [
                {
                    "id": 99,
                    "name": "v7-Q4.gguf",
                    "type": "Model",
                    "sizeKB": 2048.5,
                    "primary": false,
                    "metadata": { "format": "GGUF" }
                },
                {
                    "id": 100,
                    "name": "v7.safetensors",
                    "type": "Model",
                    "downloadUrl": "https://civitai.com/api/download/models/3501136?fileId=100",
                    "sizeKB": 111649.68,
                    "primary": true,
                    "metadata": { "format": "SafeTensor" }
                }
            ],
            "images": [{
                "url": "https://image.civitai.com/x/a/original=true/1.jpeg",
                "nsfwLevel": 1,
                "width": 100,
                "height": 200
            }]
        });
        let v = version_from_value(&ver, None);
        assert_eq!(v.id, 3501136);
        assert_eq!(v.name, "V7 BF16");
        assert_eq!(v.base_model, "Flux.1 D");
        assert_eq!(v.downloads, 120);
        assert_eq!(v.likes, 9);
        assert_eq!(v.size_kb, Some(111649.68));
        assert_eq!(v.format, "SafeTensor");
        assert_eq!(v.file_id, Some(100));
        assert_eq!(v.file_name, "v7.safetensors");
        assert_eq!(
            v.download_url,
            "https://civitai.com/api/download/models/3501136?fileId=100"
        );
        // All files are returned for the variant picker, primary first; an
        // optional file gets a fallback download link when Civitai omits one.
        assert_eq!(v.files.len(), 2);
        assert_eq!(v.files[0].id, 100);
        assert_eq!(v.files[0].name, "v7.safetensors");
        assert_eq!(v.files[0].size_kb, Some(111649.68));
        assert_eq!(v.files[0].format, "SafeTensor");
        assert_eq!(v.files[0].file_type, "Model");
        assert!(v.files[0].primary);
        assert_eq!(
            v.files[0].download_url,
            "https://civitai.com/api/download/models/3501136?fileId=100"
        );
        assert_eq!(v.files[1].id, 99);
        assert_eq!(v.files[1].name, "v7-Q4.gguf");
        assert_eq!(v.files[1].format, "GGUF");
        assert!(!v.files[1].primary);
        assert_eq!(
            v.files[1].download_url,
            "https://civitai.com/api/download/models/3501136?fileId=99"
        );
        assert_eq!(v.description, "Better at handling character LoRA");
        assert_eq!(v.training_steps, None);
        assert_eq!(v.training_epochs, None);
        assert!(v.usage_tips.is_empty());
        assert!(v.paid_access.is_none());
        assert_eq!(v.images.len(), 1);
    }

    #[test]
    fn model_versions_carry_paid_access_price_and_sale() {
        // Shape of the tRPC version's `paidAccess`: the current Buzz price
        // sits under `terms`, the struck-through list price under the sale.
        let meta = json!({
            "id": 3086841,
            "paidAccess": {
                "endsAt": null,
                "timeframeDays": null,
                "terms": { "download": { "price": 2664 }, "generation": { "free": true }, "acceptsBlueBuzz": true },
                "sale": {
                    "listTerms": { "download": { "price": 4440 } },
                    "buyerTerms": { "download": { "price": 2664 } },
                    "endsAt": "2027-01-01T00:00:00.000Z",
                    "discountType": "Percent",
                    "discountAmount": 40
                }
            }
        });
        let paid = version_from_value(&json!({ "id": 3086841 }), Some(&meta))
            .paid_access
            .expect("paid access");
        assert_eq!(paid.price, 2664);
        assert_eq!(paid.list_price, Some(4440));
        assert_eq!(paid.discount_percent, Some(40));
        assert_eq!(paid.sale_ends_at, "2027-01-01T00:00:00.000Z");
        assert_eq!(paid.ends_at, "");
    }

    #[test]
    fn model_versions_treat_free_and_malformed_access_as_unpaid() {
        let free = json!({ "paidAccess": null });
        assert!(version_from_value(&json!({ "id": 1 }), Some(&free)).paid_access.is_none());
        // A zero price is not a price; a sale must actually lower the list price.
        let zero = json!({
            "paidAccess": { "terms": { "download": { "price": 0 } } }
        });
        assert!(version_from_value(&json!({ "id": 2 }), Some(&zero)).paid_access.is_none());
        let fixed = json!({
            "paidAccess": {
                "terms": { "download": { "price": 900 } },
                "sale": {
                    "listTerms": { "download": { "price": 800 } },
                    "discountType": "Fixed",
                    "discountAmount": 100
                }
            }
        });
        let paid = version_from_value(&json!({ "id": 3 }), Some(&fixed))
            .paid_access
            .expect("paid access");
        assert_eq!(paid.price, 900);
        assert_eq!(paid.list_price, None);
        assert_eq!(paid.discount_percent, None);
    }

    #[test]
    fn model_versions_merge_training_and_usage_facts_from_trpc() {
        let ver = json!({ "id": 3282797, "name": "Krea2-v2.0" });
        let meta = json!({
            "id": 3282797,
            "steps": 3000,
            "settings": { "strength": 1.5, "minStrength": 0, "maxStrength": 2 }
        });
        let v = version_from_value(&ver, Some(&meta));
        assert_eq!(v.training_steps, Some(3000));
        assert_eq!(v.training_epochs, None);
        assert_eq!(v.usage_tips.len(), 1);
        assert_eq!(v.usage_tips[0].k, "Strength");
        assert_eq!(v.usage_tips[0].v, "1.5");
    }

    /// Live check: the Explore detail merges the site's training steps/epochs
    /// and settings tips for the example model's versions.
    #[test]
    #[ignore = "needs network"]
    fn live_model_detail_reads_training_and_usage_tips() {
        let dir = std::env::temp_dir().join("promptshelf-browse-model-detail-live");
        std::fs::create_dir_all(&dir).unwrap();
        let detail = model_detail(&dir, 2751876, None).expect("model detail");
        let version = detail
            .versions
            .iter()
            .find(|v| v.id == 3282797)
            .expect("version 3282797");
        assert_eq!(version.training_steps, Some(3000));
        assert_eq!(version.training_epochs, None);
        assert_eq!(version.usage_tips.len(), 1);
        assert_eq!(version.usage_tips[0].k, "Strength");
        assert_eq!(version.usage_tips[0].v, "1.5");
        let epochs = detail
            .versions
            .iter()
            .find(|v| v.id == 3504153)
            .expect("version 3504153");
        assert_eq!(epochs.training_steps, Some(3000));
        assert_eq!(epochs.training_epochs, Some(10));
    }

    #[test]
    fn semantic_feed_sorts_fall_back_to_the_local_page_order() {
        let q = ImageQuery {
            query: Some("woman".into()),
            sort: Some("Most Reactions".into()),
            ..ImageQuery::default()
        };
        let p = semantic_search_payload(&q);
        assert!(p.get("sort").is_none());
        let mut items = vec![
            json!({ "id": 1, "stats": { "likeCountAllTime": 2 } }),
            json!({ "id": 2, "stats": { "likeCountAllTime": 5 } }),
        ];
        sort_semantic_items(&mut items, Some("Most Reactions"));
        assert_eq!(items[0]["id"], 2);
    }

    #[test]
    fn semantic_rows_become_tiles_with_cdn_urls() {
        let item = json!({
            "id": 44059930,
            "url": "50767cd3-8bee-4328-a736-11897aef441f",
            "nsfwLevel": 1,
            "width": 512,
            "height": 720,
            "type": "image",
            "createdAt": "2024-12-06T22:11:38.454Z",
            "postId": 10002451,
            "hasMeta": false,
            "baseModel": null,
            "user": { "username": "nkdksk" },
            "stats": { "likeCountAllTime": 2, "heartCountAllTime": 3, "commentCountAllTime": 4 }
        });
        let img = search_image_from_value(&item).unwrap();
        assert_eq!(img.id, 44059930);
        assert_eq!(img.username, "nkdksk");
        assert_eq!(img.stats.hearts, 3);
        assert_eq!(img.stats.comments, 4);
        assert!(img.url.starts_with("https://image.civitai.com/"));
        assert!(img.url.contains("/width=450,optimized=true/"));
    }

    #[test]
    fn search_hint_lookup_reads_wrapped_and_flat_meta() {
        let comfy = json!({
            "workflow": {
                "nodes": [{ "type": "KSampler" }, { "type": "CLIPTextEncode" }],
                "links": [],
                "groups": []
            }
        })
        .to_string();
        // `/api/v1/images?imageId=` wraps the generation meta one level deeper.
        let wrapped = json!({
            "items": [{
                "id": 42,
                "meta": {
                    "id": 42,
                    "meta": { "prompt": "a wrapped prompt", "seed": 7, "comfy": comfy.clone() }
                }
            }]
        });
        let hint = search_hint_from_payload(&wrapped, 42).unwrap();
        assert_eq!(hint.prompt, "a wrapped prompt");
        assert_eq!(hint.workflow_nodes, Some(2));

        let flat = json!({
            "items": [{ "id": 42, "meta": { "prompt": "a flat prompt" } }]
        });
        let hint = search_hint_from_payload(&flat, 42).unwrap();
        assert_eq!(hint.prompt, "a flat prompt");
        assert_eq!(hint.workflow_nodes, None);

        // A workflow-only row still yields a hint so its tile can show the seal.
        let wf_only = json!({
            "items": [{ "id": 43, "meta": { "comfy": comfy } }]
        });
        let hint = search_hint_from_payload(&wf_only, 43).unwrap();
        assert!(hint.prompt.is_empty());
        assert_eq!(hint.workflow_nodes, Some(2));

        assert!(search_hint_from_payload(&json!({ "items": [] }), 42).is_none());

        assert!(search_row_has_prompt(&json!({ "hasPositivePrompt": true })));
        assert!(!search_row_has_prompt(&json!({ "hasPositivePrompt": false })));
        assert!(search_row_has_prompt(&json!({ "hasMeta": true })));
        assert!(!search_row_has_prompt(&json!({ "hasMeta": false })));
        assert!(search_row_has_prompt(&json!({})));
    }

    #[test]
    fn feed_images_expose_workflow_presence_and_node_count() {
        let comfy = json!({
            "workflow": {
                "nodes": [{ "type": "KSampler" }, { "type": "CLIPTextEncode" }],
                "links": [],
                "groups": []
            }
        })
        .to_string();
        let with_workflow = json!({
            "id": 7,
            "url": "https://image.civitai.com/x/a/original=true/7.jpeg",
            "meta": { "prompt": "a cat", "comfy": comfy }
        });
        let img = image_from_value(&with_workflow).unwrap();
        assert!(img.has_workflow);
        assert_eq!(img.workflow_node_count, 2);

        let plain = json!({
            "id": 8,
            "url": "https://image.civitai.com/x/a/original=true/8.jpeg",
            "meta": { "prompt": "a dog" }
        });
        let img = image_from_value(&plain).unwrap();
        assert!(!img.has_workflow);
        assert_eq!(img.workflow_node_count, 0);

        // An empty or unreadable graph is not a workflow.
        let broken = json!({
            "id": 9,
            "url": "https://image.civitai.com/x/a/original=true/9.jpeg",
            "meta": { "comfy": "not json" }
        });
        let img = image_from_value(&broken).unwrap();
        assert!(!img.has_workflow);
        assert_eq!(img.workflow_node_count, 0);
    }

    #[test]
    fn trpc_errors_classify_rate_limit_and_transient_failures() {
        assert_eq!(
            trpc_status_error(429, "Too Many Requests"),
            "CIVITAI_RATE_LIMIT"
        );
        assert_eq!(
            trpc_status_error(400, r#"{"error":"TOO_MANY_REQUESTS"}"#),
            "CIVITAI_RATE_LIMIT"
        );
        assert_eq!(trpc_status_error(401, ""), "CIVITAI_AUTH");
        assert_eq!(trpc_status_error(404, ""), "CIVITAI_NOT_FOUND");
        assert_eq!(
            trpc_status_error(
                429,
                r#"{"message":"Too many failed authentication attempts. Try again later."}"#
            ),
            "CIVITAI_KEY_REJECTED"
        );
        assert!(trpc_status_error(502, "bad gateway").starts_with("CIVITAI_NETWORK: HTTP 502"));

        assert_eq!(
            trpc_payload_error(&json!({ "error": { "message": "TOO_MANY_REQUESTS" } })).as_deref(),
            Some("CIVITAI_RATE_LIMIT")
        );
        assert!(trpc_payload_error(&json!({ "result": {} })).is_none());

        assert!(transient_semantic_error("CIVITAI_RATE_LIMIT"));
        assert!(transient_semantic_error(
            "CIVITAI_NETWORK: HTTP 503: unavailable"
        ));
        assert!(transient_semantic_error(
            "CIVITAI_NETWORK: connection refused"
        ));
        assert!(!transient_semantic_error(
            "CIVITAI_NETWORK: HTTP 400: BAD_REQUEST"
        ));
        assert!(!transient_semantic_error("CIVITAI_AUTH"));
        assert!(!transient_semantic_error("CIVITAI_KEY_REJECTED"));
    }

    #[test]
    fn decodes_authenticated_devalue_search_payload() {
        // Shape the tRPC endpoint returns when the request carries the API
        // key: `result.data` is a devalue-encoded string instead of `{json}`.
        let arr: Value = serde_json::from_str(
            r#"[
              {"items":1,"nextCursor":2,"refused":3},
              [4],
              2,
              true,
              {"id":5,"nsfwLevel":6,"url":7,"createdAt":8,"hasMeta":9,"baseModel":10,"meta":11,"stats":12},
              44059930,
              1,
              "50767cd3-8bee-4328-a736-11897aef441f",
              ["Date","2024-12-06T22:11:38.454Z"],
              false,
              -1,
              null,
              {"likeCountAllTime":13,"heartCountAllTime":14},
              2,
              3
            ]"#,
        )
        .unwrap();
        let decoded = decode_devalue_array(arr.as_array().unwrap());
        assert_eq!(decoded["nextCursor"], 2);
        assert_eq!(decoded["refused"], true);
        let item = &decoded["items"][0];
        assert_eq!(item["id"], 44059930);
        assert_eq!(item["createdAt"], "2024-12-06T22:11:38.454Z");
        assert_eq!(item["baseModel"], Value::Null);
        assert_eq!(item["stats"]["heartCountAllTime"], 3);
        let img = search_image_from_value(item).unwrap();
        assert_eq!(img.id, 44059930);
        assert_eq!(img.stats.hearts, 3);
        assert_eq!(img.created_at, "2024-12-06T22:11:38.454Z");
        assert!(img.url.starts_with("https://image.civitai.com/"));
    }

    #[test]
    fn unwraps_anonymous_and_authenticated_trpc_payloads() {
        let anon = json!({ "result": { "data": { "json": { "items": [], "nextCursor": null } } } });
        assert!(trpc_result_payload(&anon).unwrap()["items"].is_array());

        let devalue = json!([{ "items": 1 }, []]);
        let auth = json!({ "result": { "data": devalue.to_string() } });
        assert_eq!(trpc_result_payload(&auth).unwrap()["items"], json!([]));

        // A devalue error body must classify too, not fall back to generic.
        let refused = json!({
            "error": r#"[{"message":1,"code":2,"data":3},"search_refused",-32022,{"code":4,"httpStatus":5,"path":6},"UNPROCESSABLE_CONTENT",422,"semanticImageSearch.search"]"#
        });
        assert_eq!(
            trpc_payload_error(&refused).as_deref(),
            Some("CIVITAI_SEARCH_REFUSED")
        );
        let forbidden = json!({
            "error": r#"[{"message":1,"code":2,"data":3},"FORBIDDEN",-32003,{"code":1,"httpStatus":4,"path":5},403,"semanticImageSearch.searchVideos"]"#
        });
        assert_eq!(
            trpc_payload_error(&forbidden).as_deref(),
            Some("CIVITAI_AUTH")
        );
        let rate = json!({
            "error": r#"[{"message":1},"TOO_MANY_REQUESTS",-32000]"#
        });
        assert_eq!(
            trpc_payload_error(&rate).as_deref(),
            Some("CIVITAI_RATE_LIMIT")
        );
    }

    #[test]
    fn semantic_filter_caps_and_period_cutoffs() {
        assert!(nsfw_permits(1, Some("None")));
        assert!(!nsfw_permits(2, Some("None")));
        assert!(nsfw_permits(2, Some("Soft")));
        assert!(!nsfw_permits(4, Some("Soft")));
        assert!(nsfw_permits(4, Some("Mature")));
        assert!(nsfw_permits(16, Some("X")));
        assert_eq!(browsing_level_of(Some("None")), 1);
        assert_eq!(browsing_level_of(Some("Soft")), 3);
        assert_eq!(browsing_level_of(Some("X")), 31);

        let now = DateTime::parse_from_rfc3339("2026-12-16T12:34:56Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(
            period_cutoff(Some("Month"), now).as_deref(),
            Some("2026-11-16T12:00:00.000Z")
        );
        assert_eq!(
            period_cutoff(Some("Day"), now).as_deref(),
            Some("2026-12-15T12:00:00.000Z")
        );
        assert_eq!(
            period_cutoff(Some("Year"), now).as_deref(),
            Some("2025-12-16T12:00:00.000Z")
        );
        assert_eq!(period_cutoff(Some("AllTime"), now), None);
    }

    #[test]
    fn auto_react_uses_the_daily_most_collected_feed() {
        let q = auto_react_query(Some("red"), 50);
        assert_eq!(q.limit, Some(50));
        assert_eq!(q.sort.as_deref(), Some("Most Collected"));
        // The API enum is `Day`; "Today" is only the label in Explore.
        assert_eq!(q.period.as_deref(), Some("Day"));
        assert_eq!(q.nsfw.as_deref(), Some("X"));
        assert_eq!(q.domain.as_deref(), Some("red"));
        // The API caps a page at 100.
        assert_eq!(auto_react_query(None, 500).limit, Some(100));
    }

    #[test]
    fn asks_the_resizer_for_a_smaller_render() {
        assert_eq!(
            sized("https://image.civitai.com/x/a/original=true/1.jpeg", 450),
            "https://image.civitai.com/x/a/width=450,optimized=true/1.jpeg"
        );
        // already-sized URLs are left alone
        assert_eq!(
            sized("https://image.civitai.com/x/a/width=450/1.jpeg", 450),
            "https://image.civitai.com/x/a/width=450/1.jpeg"
        );
    }

    #[test]
    fn reads_both_meta_shapes() {
        let direct = json!({
            "id": 5,
            "url": "https://image.civitai.com/x/a/original=true/1.jpeg",
            "width": 100,
            "height": 200,
            "nsfwLevel": "None",
            "username": "u",
            "createdAt": "2024-01-01T00:00:00Z",
            "baseModel": "SDXL 1.0",
            "stats": { "heartCount": 3, "commentCount": 1 },
            "meta": { "prompt": "a prompt", "seed": 42 }
        });
        let img = image_from_value(&direct).unwrap();
        assert_eq!(img.id, 5);
        assert_eq!(img.prompt, "a prompt");
        assert_eq!(img.stats.hearts, 3);
        assert_eq!(img.nsfw, "None");
        assert_eq!(img.nsfw_level, 1);

        // the imageId endpoint wraps the payload one level deeper
        let envelope = json!({
            "id": 5,
            "url": "https://image.civitai.com/x/a/original=true/1.jpeg",
            "meta": { "id": 5, "meta": { "prompt": "wrapped" } }
        });
        assert_eq!(meta_view(&envelope).unwrap()["prompt"], "wrapped");
        assert_eq!(image_from_value(&envelope).unwrap().prompt, "wrapped");
    }

    #[test]
    fn normalises_both_nsfw_shapes() {
        // model-version previews use a numeric level
        assert_eq!(nsfw_level_of(&json!({ "nsfwLevel": 1 })), 1);
        assert_eq!(nsfw_level_of(&json!({ "nsfwLevel": 4 })), 4);
        assert_eq!(nsfw_level_of(&json!({ "nsfwLevel": 8 })), 8);
        // the image feed omits nsfwLevel and uses browsingLevel
        assert_eq!(nsfw_level_of(&json!({ "browsingLevel": 2 })), 2);
        // the image feed uses string labels
        assert_eq!(nsfw_level_of(&json!({ "nsfwLevel": "Mature" })), 4);
        assert_eq!(nsfw_level_of(&json!({ "nsfwLevel": "X" })), 8);
        assert_eq!(nsfw_level_of(&json!({ "nsfwLevel": "Soft" })), 2);
        assert_eq!(nsfw_level_of(&json!({ "nsfwLevel": "None" })), 1);
        // X bit flags can arrive as 8 or 16; both canonicalise
        assert_eq!(nsfw_level_of(&json!({ "nsfwLevel": 16 })), 8);
        // safe feed images carry nsfwLevel: null + a browsingLevel bit
        assert_eq!(
            nsfw_level_of(&json!({ "nsfwLevel": null, "browsingLevel": 16 })),
            8
        );
        assert_eq!(
            nsfw_level_of(&json!({ "nsfwLevel": null, "browsingLevel": 4 })),
            4
        );
        assert_eq!(nsfw_label(1), "None");
        assert_eq!(nsfw_label(2), "Soft");
        assert_eq!(nsfw_label(4), "Mature");
        assert_eq!(nsfw_label(15), "X");
    }

    #[test]
    fn merges_generation_resources() {
        let meta = json!({
            "civitaiResources": [
                { "type": "lora", "modelVersionName": "Detail", "weight": 0.7, "modelVersionId": 8 }
            ],
            "resources": [
                { "type": "lora", "name": "Detail", "weight": 0.7 },
                { "type": "checkpoint", "name": "Base", "weight": 1.0 }
            ]
        });
        let res = resources_of(&meta);
        assert_eq!(res.len(), 2);
        assert_eq!(res[0].name, "Detail");
        assert_eq!(res[0].weight, Some(0.7));
        assert_eq!(res[1].kind, "checkpoint");
    }

    #[test]
    fn resources_keep_model_title_and_version_separately() {
        let meta = json!({
            "civitaiResources": [
                { "type": "checkpoint", "modelName": "Krea 2 TURBO", "modelId": 2723583, "modelVersionId": 3060999 },
                { "type": "lora", "modelName": "Krea 2 NSFW V5", "modelVersionName": "v3", "weight": 1.0, "modelId": 2725430, "modelVersionId": 3071760 },
                { "type": "lora", "modelName": "Krea 2 NSFW V5", "modelVersionName": "v2", "weight": 0.65, "modelId": 2725430, "modelVersionId": 3071759 }
            ],
            "resources": [
                { "type": "lora", "name": "Krea 2 NSFW V5", "weight": 0.65 }
            ]
        });
        let res = resources_of(&meta);
        assert_eq!(res.len(), 3);
        assert_eq!(res[0].name, "Krea 2 TURBO");
        assert_eq!(res[0].version_name, "");
        assert_eq!(res[0].model_id, Some(2723583));
        assert_eq!(res[1].name, "Krea 2 NSFW V5");
        assert_eq!(res[1].version_name, "v3");
        assert_eq!(res[1].weight, Some(1.0));
        assert_eq!(res[2].version_name, "v2");
        assert_eq!(res[2].weight, Some(0.65));
        assert_eq!(res[2].model_version_id, Some(3071759));
    }

    #[test]
    fn version_titles_split_model_and_version() {
        let v = json!({
            "name": "v3",
            "modelId": 2725430,
            "model": { "id": 2725430, "name": "Krea 2 NSFW V5" }
        });
        let (mid, model, ver) = version_titles(&v);
        assert_eq!(mid, Some(2725430));
        assert_eq!(model, "Krea 2 NSFW V5");
        assert_eq!(ver, "v3");
        let v = json!({ "name": "Solo version" });
        let (mid, model, ver) = version_titles(&v);
        assert_eq!(mid, None);
        assert_eq!(model, "");
        assert_eq!(ver, "Solo version");
    }

    #[test]
    fn enrichment_promotes_a_version_only_title_to_the_model_name() {
        let mut r = BrowseResource {
            kind: "lora".into(),
            name: "v3".into(),
            version_name: String::new(),
            model_id: None,
            weight: Some(1.0),
            model_version_id: Some(3071760),
        };
        apply_version_titles(&mut r, Some(2725430), "Krea 2 NSFW V5", "v3");
        assert_eq!(r.name, "Krea 2 NSFW V5");
        assert_eq!(r.version_name, "v3");
        assert_eq!(r.model_id, Some(2725430));

        let mut solo = BrowseResource {
            kind: "lora".into(),
            name: String::new(),
            version_name: String::new(),
            model_id: None,
            weight: None,
            model_version_id: Some(5),
        };
        apply_version_titles(&mut solo, None, "", "Solo v1");
        assert_eq!(solo.name, "Solo v1");
        assert_eq!(solo.version_name, "");
    }

    #[test]
    fn version_name_prefers_title_and_falls_back_to_model() {
        let v = json!({ "name": "V7 FP8", "model": { "name": "FinePorn v7" } });
        let (_, model, ver) = version_titles(&v);
        assert_eq!(model, "FinePorn v7");
        assert_eq!(ver, "V7 FP8");
        let v = json!({ "name": "V7 FP8" });
        let (_, model, ver) = version_titles(&v);
        assert_eq!(model, "");
        assert_eq!(ver, "V7 FP8");
    }

    #[test]
    fn builds_model_cards_with_a_sized_cover() {
        let model = json!({
            "id": 1,
            "name": "Model",
            "type": "LORA",
            "creator": { "username": "author" },
            "stats": { "thumbsUpCount": 12, "downloadCount": 300, "commentCount": 4 },
            "tags": ["a", "b"],
            "baseModels": ["SDXL 1.0"],
            "modelVersions": [{
                "id": 9,
                "name": "v1",
                "publishedAt": "2024-01-01T00:00:00Z",
                "images": [{
                    "id": 2,
                    "url": "https://image.civitai.com/x/a/original=true/1.jpeg",
                    "nsfwLevel": 1,
                    "width": 100,
                    "height": 200
                }]
            }]
        });
        let b = model_from_value(&model, "https://civitai.com").unwrap();
        assert_eq!(b.version_id, Some(9));
        assert_eq!(b.username, "author");
        assert_eq!(b.stats.likes, 12);
        assert_eq!(
            b.cover_url,
            "https://image.civitai.com/x/a/width=450,optimized=true/1.jpeg"
        );
        assert_eq!(b.page_url, "https://civitai.com/models/1?modelVersionId=9");
    }

    #[test]
    fn reads_image_tags_and_dedupes_them() {
        let item = json!({
            "tags": [
                { "id": 1, "name": "woman" },
                { "id": 2, "name": "  " },
                { "id": 3, "name": "Woman" },
                "solo"
            ]
        });
        assert_eq!(image_tags_of(&item), vec!["woman", "solo"]);
        // ids seen here are learned, so a clicked detail tag resolves later
        assert_eq!(tag_id("Woman"), Some(1));
        assert!(image_tags_of(&json!({})).is_empty());
    }

    #[test]
    fn summarises_the_embedded_comfy_graph_for_the_card() {
        let comfy = json!({
            "workflow": {
                "nodes": [
                    { "type": "KSampler" },
                    { "type": "KSampler" },
                    { "type": "CLIPTextEncode" },
                    { "type": "MarkdownNote" }
                ],
                "links": [1, 2, 3],
                "groups": [{ "title": "Prompt" }]
            }
        });
        let meta = json!({ "comfy": comfy.to_string() });
        let wf = workflow_of(&meta).expect("workflow");
        assert_eq!(wf.engine, "ComfyUI");
        assert_eq!(wf.node_count, 4);
        assert_eq!(wf.link_count, 3);
        assert_eq!(wf.group_count, 1);
        // notes are counted but never listed as a node class
        assert_eq!(wf.node_types[0].name, "KSampler");
        assert_eq!(wf.node_types[0].count, 2);
        assert!(!wf.node_types.iter().any(|n| n.name == "MarkdownNote"));
        // the clipboard payload is the graph itself, not the envelope
        let parsed: Value = serde_json::from_str(&wf.json).unwrap();
        assert!(parsed.get("nodes").is_some());
        assert!(parsed.get("prompt").is_none());
    }

    #[test]
    fn api_format_workflows_still_copy_as_json() {
        let comfy = json!({
            "prompt": {
                "3": { "class_type": "KSampler", "inputs": {} },
                "6": { "class_type": "CLIPTextEncode", "inputs": {} }
            }
        });
        let meta = json!({ "comfy": comfy.to_string() });
        let wf = workflow_of(&meta).expect("workflow");
        assert_eq!(wf.node_count, 2);
        assert!(wf.json.contains("KSampler"));
        // no graph, no card
        assert!(workflow_of(&json!({})).is_none());
        assert!(workflow_of(&json!({ "comfy": "not json" })).is_none());
    }

    #[test]
    fn metadata_only_keeps_rows_with_generation_meta() {
        // direct meta as the feed returns it
        assert!(has_metadata(&json!({ "meta": { "prompt": "a cat", "seed": 1 } })));
        // seed-only meta still counts as published metadata
        assert!(has_metadata(&json!({ "meta": { "seed": 42 } })));
        // wrapped shape (`meta: { id, meta: { … } }`)
        assert!(has_metadata(&json!({ "meta": { "id": 5, "meta": { "steps": 20 } } })));
        // no meta key, empty placeholder, and wrapped-but-empty carry none
        assert!(!has_metadata(&json!({ "id": 5 })));
        assert!(!has_metadata(&json!({ "meta": {} })));
        assert!(!has_metadata(&json!({ "meta": { "id": 5, "meta": {} } })));
    }

    #[test]
    fn image_query_accepts_hide_saved_flag() {
        let q: ImageQuery =
            serde_json::from_value(json!({ "hide_saved": true, "limit": 36 })).unwrap();
        assert_eq!(q.hide_saved, Some(true));
        let plain: ImageQuery = serde_json::from_value(json!({ "limit": 36 })).unwrap();
        assert_eq!(plain.hide_saved, None);
    }

    #[test]
    fn saved_image_ids_reads_only_civitai_image_origins() {
        let dir = std::env::temp_dir().join(format!(
            "promptshelf-browse-saved-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = crate::store::open(&dir).unwrap();
        for (id, key) in [
            ("a", Some("civitai:images:111")),
            ("b", Some("civitai:images:222")),
            ("c", Some("civitai:posts:333")),
            ("d", Some("civitai:model:4:5")),
            ("e", Some("civitai:images:notanumber")),
            ("f", None),
            ("g", Some("civitai:images:0")),
        ] {
            conn.execute(
                "INSERT INTO cards (id, created_at, updated_at, source_key) VALUES (?1, 'now', 'now', ?2)",
                rusqlite::params![id, key],
            )
            .unwrap();
        }
        drop(conn);

        let ids = saved_image_ids(&dir).unwrap();
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&111));
        assert!(ids.contains(&222));
        assert!(is_saved_image(&json!({ "id": 111 }), &ids));
        assert!(!is_saved_image(&json!({ "id": 333 }), &ids));
        assert!(!is_saved_image(&json!({ "id": 111 }), &HashSet::new()));
        assert!(!is_saved_image(&json!({}), &ids));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live check: semantic search with a stored API key returns the
    /// devalue-encoded payload, and the selected filters still apply.
    #[test]
    #[ignore = "needs network and CIVITAI_TEST_KEY"]
    fn live_semantic_search_with_api_key_and_filters() {
        let key = std::env::var("CIVITAI_TEST_KEY").expect("CIVITAI_TEST_KEY");
        let dir = std::env::temp_dir().join("promptshelf-browse-live-key");
        std::fs::create_dir_all(&dir).unwrap();
        let conn = crate::store::open(&dir).unwrap();
        crate::store::put_setting(&conn, "civitai_api_key", &key).unwrap();
        drop(conn);

        let base = ImageQuery {
            query: Some("red".into()),
            nsfw: Some("X".into()),
            limit: Some(10),
            ..ImageQuery::default()
        };
        let page = images_page(&dir, &base).expect("search with key");
        assert!(!page.items.is_empty());
        assert!(page.next_cursor.is_some());
        assert!(
            page.items.iter().any(|item| !item.prompt.is_empty()),
            "search tiles should carry prompts for hover"
        );

        let newest = images_page(
            &dir,
            &ImageQuery {
                sort: Some("Newest".into()),
                ..base.clone()
            },
        )
        .expect("newest search");
        assert!(newest.items[0].created_at >= newest.items[1].created_at);

        for (label, patch) in [
            ("base", ImageQuery { base_model: Some("SDXL 1.0".into()), ..base.clone() }),
            ("tag", ImageQuery { tag: Some("anime".into()), ..base.clone() }),
            ("period", ImageQuery { period: Some("Day".into()), ..base.clone() }),
            ("media", ImageQuery { media_type: Some("image".into()), ..base.clone() }),
            ("meta", ImageQuery { meta_only: Some(true), ..base.clone() }),
            ("soft", ImageQuery { nsfw: Some("Soft".into()), ..base.clone() }),
        ] {
            let filtered = images_page(&dir, &patch).unwrap_or_else(|e| panic!("{label}: {e}"));
            assert!(!filtered.items.is_empty(), "{label} filter returned nothing");
            if label == "soft" {
                assert!(filtered.items.iter().all(|i| i.nsfw_level <= 2));
            }
        }

        let refused = match images_page(
            &dir,
            &ImageQuery {
                query: Some("nude".into()),
                nsfw: Some("X".into()),
                ..ImageQuery::default()
            },
        ) {
            Ok(_) => panic!("profane query should be refused"),
            Err(e) => e,
        };
        assert_eq!(refused, "CIVITAI_SEARCH_REFUSED");
    }

    #[test]
    fn user_profile_parses_stats_bio_and_badges() {
        let payload = json!({
            "id": 4298812,
            "username": "prompt_bit_sorcerer",
            "profilePicture": {
                "name": "2024-10-31-160242.png",
                "url": "a9a5400f-4bab-40b6-9458-3b22b2ddd3ef"
            },
            "createdAt": "2024-05-07T20:23:42.243Z",
            "profile": { "bio": "<p>Making <b>things</b></p>" },
            "stats": {
                "followerCountAllTime": 11151,
                "thumbsUpCountAllTime": 1986,
                "downloadCountAllTime": 39419,
                "reactionCountAllTime": 290805,
                "uploadCountAllTime": 10
            },
            "cosmetics": [
                {
                    "equippedAt": null,
                    "cosmetic": {
                        "type": "Badge",
                        "name": "Halloween Contest Participant 2024",
                        "description": "Awarded for participating",
                        "data": { "url": "3e637dbd-18ee-4bea-9bb5-79a96171ab77" }
                    }
                },
                {
                    "equippedAt": "2025-07-28T20:51:28.317Z",
                    "cosmetic": {
                        "type": "Badge",
                        "name": "Mystery Badge 2024",
                        "description": "Support Copax",
                        "data": { "url": "98efe4ad-3c31-430f-97d1-4bb31d3837e4" }
                    }
                },
                {
                    "equippedAt": "2025-03-06T03:54:29.037Z",
                    "cosmetic": {
                        "type": "ProfileBackground",
                        "name": "Spine Background",
                        "data": { "url": "aaf30e52-8df2-4e49-8bea-96d9d27dcdcd" }
                    }
                }
            ]
        });
        let profile = user_profile_from_value("prompt_bit_sorcerer", &payload, Some("com"));
        assert_eq!(profile.id, 4298812);
        assert_eq!(profile.username, "prompt_bit_sorcerer");
        assert_eq!(
            profile.avatar_url,
            "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/a9a5400f-4bab-40b6-9458-3b22b2ddd3ef/width=450,original=false,optimized=true/2024-10-31-160242.jpeg"
        );
        assert_eq!(profile.created_at, "2024-05-07T20:23:42.243Z");
        assert_eq!(profile.bio, "Making things");
        assert_eq!(profile.stats.followers, 11151);
        assert_eq!(profile.stats.likes, 1986);
        assert_eq!(profile.stats.downloads, 39419);
        assert_eq!(profile.stats.reactions, 290805);
        assert_eq!(profile.stats.uploads, 10);
        assert_eq!(profile.page_url, "https://civitai.com/user/prompt_bit_sorcerer");
        assert_eq!(profile.badges.len(), 2);
        assert!(profile.badges[0].equipped);
        assert_eq!(profile.badges[0].name, "Mystery Badge 2024");
        assert_eq!(
            profile.badges[0].image_url,
            "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/98efe4ad-3c31-430f-97d1-4bb31d3837e4/width=96,optimized=true/98efe4ad-3c31-430f-97d1-4bb31d3837e4.jpeg"
        );
        assert!(!profile.badges[1].equipped);

        let empty = user_profile_from_value("ghost", &json!({}), Some("red"));
        assert_eq!(empty.username, "ghost");
        assert_eq!(empty.page_url, "https://civitai.red/user/ghost");
        assert!(empty.avatar_url.is_empty());
        assert_eq!(empty.stats.followers, 0);
        assert!(empty.badges.is_empty());
    }

    /// Live check: the detail call must bring back the image's own tags (the
    /// feed omits them, and post tags are empty on most uploads) and the
    /// embedded graph for the copy button.
    #[test]
    #[ignore = "needs network"]
    fn live_image_detail_carries_tags_and_workflow() {
        let dir = std::env::temp_dir().join("promptshelf-browse-live");
        std::fs::create_dir_all(&dir).unwrap();
        let detail = image_detail(&dir, 151001321, Some("com")).expect("detail");
        assert!(!detail.tags.is_empty(), "tags: {:?}", detail.tags);
        let wf = detail.workflow.expect("workflow");
        assert!(wf.node_count > 0);
        // UI-format graphs carry `nodes`; API-format ones `class_type`.
        assert!(wf.json.contains("\"nodes\"") || wf.json.contains("class_type"));
    }
}
