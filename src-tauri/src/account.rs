//! Civitai account: profile, Buzz balance, reactions and the daily boost.
//!
//! Everything here runs in the Rust process, so the webview never talks to
//! Civitai directly and the API key stays on the native side. The endpoints
//! are the ones the site's own UI calls:
//!
//! * `GET  /api/v1/me`                              — profile
//! * `GET  /api/v1/users?ids=<id>`                  — avatar lookup
//! * `GET  /api/trpc/buzz.getBuzzAccount`           — blue/green/yellow pools
//! * `POST /api/trpc/buzz.claimDailyBoostReward`    — the daily 25 Buzz
//! * `POST /api/trpc/reaction.toggleWithPoints`     — Like/Heart/Laugh/Cry
//!
//! tRPC answers are wrapped in `result.data.json` (or an array of those for a
//! batched call), so responses are parsed through [`trpc_payload`] instead of
//! binding straight to a struct.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tauri::Emitter;

const MAX_BODY: u64 = 4 * 1024 * 1024;
/// Settings row holding the UTC date (`YYYY-MM-DD`) of the last daily claim.
/// Civitai has no read endpoint for the claim status, so the app remembers the
/// successful claim itself; the reset follows the site's 00:00 UTC boundary.
const CLAIM_KEY: &str = "civitai_daily_claim_date";
/// Settings row holding the UTC date of the last auto-reaction run. Set as
/// soon as a run starts, so a restart cannot fire the same 50 reactions twice.
const AUTO_KEY: &str = "civitai_auto_react_date";
/// How many posts the daily auto-reaction run touches, and the pause between
/// them. Civitai throttles reactions aggressively, so this stays deliberate.
const AUTO_LIMIT: u32 = 50;
const AUTO_DELAY: Duration = Duration::from_secs(2);
/// Daily ledger of positive Buzz-balance changes per pool, plus the last seen
/// balance used to compute the next delta.
const BUZZ_TODAY_KEY: &str = "civitai_buzz_today";
const BUZZ_LAST_KEY: &str = "civitai_buzz_last";
/// Settings row holding the library-relative path of the picture the user
/// picked locally. Civitai's CDN refuses some requests, so a local avatar is
/// the dependable fallback — and it wins over the remote one when present.
const AVATAR_KEY: &str = "civitai_avatar_local";
/// Folder inside the library dir that holds local avatars.
const AVATAR_DIR: &str = "avatars";
const BROWSER_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const AVATAR_CDN: &str = "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA";

/// Allowed reactions. `Dislike` is intentionally absent: Civitai rejects it
/// for images and posts, and only the four positive ones earn Buzz.
const REACTIONS: [&str; 4] = ["Like", "Heart", "Laugh", "Cry"];
const ENTITY_TYPES: [&str; 2] = ["post", "image"];

// ---------------------------------------------------------------- payloads

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct BuzzBalance {
    pub blue: i64,
    pub green: i64,
    pub yellow: i64,
}

/// Persisted shape of the daily Buzz ledger. Kept separate from
/// [`BuzzBalance`] so the stored date can travel with the pools.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct DailyBuzz {
    #[serde(default)]
    date: String,
    #[serde(default)]
    blue: i64,
    #[serde(default)]
    green: i64,
    #[serde(default)]
    yellow: i64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct CivitaiProfile {
    pub id: i64,
    pub username: String,
    /// Absolute CDN URL; empty when the account has no avatar.
    pub avatar_url: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct AccountSnapshot {
    /// False when no API key was saved yet.
    pub has_token: bool,
    pub profile: Option<CivitaiProfile>,
    pub buzz: Option<BuzzBalance>,
    /// `CIVITAI_AUTH` / `CIVITAI_SCOPE` / `CIVITAI_NETWORK` when the profile
    /// could not be read; the header then falls back to the generic avatar.
    pub profile_error: Option<String>,
    /// Missing `BuzzRead` is common (older keys), so the profile still loads
    /// and only the balance card explains what to fix.
    pub buzz_error: Option<String>,
    /// True when the daily boost was already collected today (UTC date).
    pub daily_claimed_today: bool,
    /// Buzz added today (UTC) per pool, inferred from positive balance deltas
    /// observed while the app is running.
    pub buzz_today: BuzzBalance,
    /// Library-relative path of a locally uploaded avatar; empty when the user
    /// still uses the Civitai picture. The UI prefers this one when set.
    pub local_avatar: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct ReactionResult {
    /// `Some` when the server told us the resulting state; `None` when the
    /// response only carried the points.
    pub active: Option<bool>,
    pub buzz: Option<i64>,
}

#[derive(Serialize, Clone, Debug)]
pub struct ClaimResult {
    pub buzz: Option<i64>,
    pub balance: Option<BuzzBalance>,
    pub already_claimed: bool,
}

/// Live state of the daily auto-reaction run. Mirrored by the
/// `civitai-auto-react` event and by [`civitai_auto_react_status`].
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct AutoReactStatus {
    pub running: bool,
    pub done: u32,
    pub total: u32,
    /// Reactions the server accepted (0 when it only toggled one off).
    pub reacted: u32,
    /// Reactions that failed but did not abort the run.
    pub failed: u32,
    pub error: Option<String>,
    /// True once the run was started today (UTC); the button stays disabled.
    pub used_today: bool,
}

#[derive(Default)]
struct AutoReactJob {
    running: bool,
    done: u32,
    total: u32,
    reacted: u32,
    failed: u32,
    error: Option<String>,
}

static AUTO_REACT: OnceLock<Mutex<AutoReactJob>> = OnceLock::new();

// ---------------------------------------------------------------- helpers

fn host(domain: Option<&str>) -> &'static str {
    match domain {
        Some(d) if d.eq_ignore_ascii_case("red") => "https://civitai.red",
        _ => "https://civitai.com",
    }
}

fn agent(domain: Option<&str>) -> ureq::Agent {
    let red = host(domain).ends_with(".red");
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(30))
        .user_agent(if red { BROWSER_UA } else { "PromptShelf/0.3" })
        .build()
}

fn api_key(dir: &Path) -> String {
    crate::store::open(dir)
        .and_then(|c| crate::store::read_civitai_key(&c))
        .unwrap_or_default()
}

fn utc_today() -> String {
    chrono::Utc::now().format("%Y-%m-%d").to_string()
}

fn claimed_on(stored: Option<&str>, today: &str) -> bool {
    stored.map(|s| s.trim() == today.trim()).unwrap_or(false)
}

fn daily_claimed_today(dir: &Path) -> bool {
    let stored = crate::store::open(dir)
        .and_then(|c| crate::store::read_setting(&c, CLAIM_KEY))
        .ok()
        .flatten();
    claimed_on(stored.as_deref(), &utc_today())
}

fn mark_daily_claim(dir: &Path) {
    if let Ok(conn) = crate::store::open(dir) {
        let _ = crate::store::put_setting(&conn, CLAIM_KEY, &utc_today());
    }
}

fn auto_job() -> MutexGuard<'static, AutoReactJob> {
    AUTO_REACT
        .get_or_init(|| Mutex::new(AutoReactJob::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn auto_reacted_today(dir: &Path) -> bool {
    let stored = crate::store::open(dir)
        .and_then(|c| crate::store::read_setting(&c, AUTO_KEY))
        .ok()
        .flatten();
    claimed_on(stored.as_deref(), &utc_today())
}

fn mark_auto_react(dir: &Path) {
    if let Ok(conn) = crate::store::open(dir) {
        let _ = crate::store::put_setting(&conn, AUTO_KEY, &utc_today());
    }
}

fn clear_auto_react(dir: &Path) {
    if let Ok(conn) = crate::store::open(dir) {
        let _ = crate::store::put_setting(&conn, AUTO_KEY, "");
    }
}

fn auto_status(dir: &Path) -> AutoReactStatus {
    let job = auto_job();
    AutoReactStatus {
        running: job.running,
        done: job.done,
        total: job.total,
        reacted: job.reacted,
        failed: job.failed,
        error: job.error.clone(),
        used_today: auto_reacted_today(dir),
    }
}

fn emit_auto(app: &tauri::AppHandle, dir: &Path) {
    let status = auto_status(dir);
    let _ = app.emit("civitai-auto-react", status);
}

/// Positive difference between two balance snapshots. Negative moves mean Buzz
/// was spent and are not counted as "added today".
fn buzz_gain(last: Option<&BuzzBalance>, next: &BuzzBalance) -> BuzzBalance {
    match last {
        Some(last) => BuzzBalance {
            blue: (next.blue - last.blue).max(0),
            green: (next.green - last.green).max(0),
            yellow: (next.yellow - last.yellow).max(0),
        },
        None => BuzzBalance::default(),
    }
}

fn record_buzz(dir: &Path, next: &BuzzBalance) {
    let Ok(conn) = crate::store::open(dir) else {
        return;
    };
    let today = utc_today();
    let read = |key: &str| {
        crate::store::read_setting(&conn, key)
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str::<DailyBuzz>(&s).ok())
    };
    let mut ledger = read(BUZZ_TODAY_KEY).unwrap_or_default();
    if ledger.date != today {
        ledger = DailyBuzz {
            date: today.clone(),
            ..DailyBuzz::default()
        };
    }
    let last = read(BUZZ_LAST_KEY).filter(|last| last.date == today);
    let last_balance = last.as_ref().map(|last| BuzzBalance {
        blue: last.blue,
        green: last.green,
        yellow: last.yellow,
    });
    let gain = buzz_gain(last_balance.as_ref(), next);
    ledger.blue += gain.blue;
    ledger.green += gain.green;
    ledger.yellow += gain.yellow;
    let snapshot = DailyBuzz {
        date: today,
        blue: next.blue,
        green: next.green,
        yellow: next.yellow,
    };
    if let Ok(text) = serde_json::to_string(&ledger) {
        let _ = crate::store::put_setting(&conn, BUZZ_TODAY_KEY, &text);
    }
    if let Ok(text) = serde_json::to_string(&snapshot) {
        let _ = crate::store::put_setting(&conn, BUZZ_LAST_KEY, &text);
    }
}

fn read_buzz_today(dir: &Path) -> BuzzBalance {
    let Ok(conn) = crate::store::open(dir) else {
        return BuzzBalance::default();
    };
    let ledger = crate::store::read_setting(&conn, BUZZ_TODAY_KEY)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<DailyBuzz>(&s).ok());
    match ledger {
        Some(ledger) if ledger.date == utc_today() => BuzzBalance {
            blue: ledger.blue,
            green: ledger.green,
            yellow: ledger.yellow,
        },
        _ => BuzzBalance::default(),
    }
}

fn to_i64(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return Some(n);
    }
    if let Some(n) = value.as_u64() {
        return i64::try_from(n).ok();
    }
    if let Some(n) = value.as_f64() {
        return Some(n.round() as i64);
    }
    value.as_str().and_then(|s| s.trim().parse::<i64>().ok())
}

fn number_in(value: &Value) -> Option<i64> {
    if let Some(n) = to_i64(value) {
        return Some(n);
    }
    let obj = value.as_object()?;
    for key in ["amount", "balance", "value", "points", "count", "total"] {
        if let Some(n) = obj.get(key).and_then(to_i64) {
            return Some(n);
        }
    }
    None
}

/// Walks arrays/objects looking for the first numeric value under any of
/// `keys`. tRPC payloads change shape between releases, so a tolerant search
/// beats a brittle struct for these few read-only fields.
fn find_number(value: &Value, keys: &[&str]) -> Option<i64> {
    match value {
        Value::Array(items) => items.iter().find_map(|v| find_number(v, keys)),
        Value::Object(obj) => {
            for key in keys {
                if let Some(v) = obj.get(*key) {
                    if let Some(n) = number_in(v) {
                        return Some(n);
                    }
                }
            }
            obj.values().find_map(|v| find_number(v, keys))
        }
        _ => None,
    }
}

fn find_bool(value: &Value, keys: &[&str]) -> Option<bool> {
    match value {
        Value::Array(items) => items.iter().find_map(|v| find_bool(v, keys)),
        Value::Object(obj) => {
            for key in keys {
                if let Some(v) = obj.get(*key).and_then(Value::as_bool) {
                    return Some(v);
                }
            }
            obj.values().find_map(|v| find_bool(v, keys))
        }
        _ => None,
    }
}

/// `{result:{data:{json:…}}}` for one call, `[ … ]` for a batched one.
fn trpc_payload(value: &Value) -> Option<&Value> {
    match value {
        Value::Array(items) => items.first().and_then(trpc_payload),
        Value::Object(obj) => {
            let result = obj.get("result")?;
            if let Value::Array(items) = result {
                return items.first().and_then(trpc_payload);
            }
            let data = result.get("data")?;
            data.get("json").or(Some(data))
        }
        _ => None,
    }
}

fn trpc_error_message(value: &Value) -> Option<String> {
    let err = value.get("error")?;
    let json = err.get("json").unwrap_or(err);
    let message = json
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let code = json
        .get("data")
        .and_then(|d| d.get("code"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    Some(format!("{code} {message}").trim().to_string())
}

/// tRPC sometimes answers `200 OK` with an `error` envelope (notably for
/// batched calls), so map that shape to the same codes as HTTP failures.
fn wrapped_error(value: &Value) -> Option<String> {
    let err = value.get("error")?;
    let json = err.get("json").unwrap_or(err);
    let message = json
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let code = json
        .get("data")
        .and_then(|d| d.get("code"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let status = json
        .get("data")
        .and_then(|d| d.get("httpStatus"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as u16;
    let lower = format!("{code} {message}").to_lowercase();
    let mapped = if status == 401 || lower.contains("unauthorized") {
        "CIVITAI_AUTH"
    } else if status == 403 || lower.contains("forbidden") || lower.contains("scope") {
        "CIVITAI_SCOPE"
    } else if status == 429 || lower.contains("too many") || lower.contains("rate limit") {
        "CIVITAI_RATE_LIMIT"
    } else if lower.contains("already") && (lower.contains("claim") || lower.contains("reward")) {
        "CIVITAI_ALREADY_CLAIMED"
    } else {
        "CIVITAI_NETWORK"
    };
    Some(if mapped == "CIVITAI_NETWORK" {
        format!("CIVITAI_NETWORK: {code} {message}")
            .trim()
            .to_string()
    } else {
        mapped.to_string()
    })
}

fn redact(url: &str) -> String {
    // Never log the token. The key travels only in a header, but be defensive
    // about any future query-string form.
    if let Some((head, _)) = url.split_once("token=") {
        format!("{head}token=***")
    } else {
        url.to_string()
    }
}

fn request_error(code: u16, body: &str) -> String {
    let parsed = serde_json::from_str::<Value>(body).ok();
    let detail = parsed
        .as_ref()
        .and_then(trpc_error_message)
        .unwrap_or_default();
    let lower = format!("{body} {detail}").to_lowercase();
    match code {
        401 => "CIVITAI_AUTH".to_string(),
        403 => "CIVITAI_SCOPE".to_string(),
        429 => "CIVITAI_RATE_LIMIT".to_string(),
        404 => "CIVITAI_NOT_FOUND".to_string(),
        _ if lower.contains("already") && lower.contains("claim") => {
            "CIVITAI_ALREADY_CLAIMED".to_string()
        }
        _ => format!(
            "CIVITAI_NETWORK: HTTP {code}: {}",
            body.chars().take(180).collect::<String>()
        ),
    }
}

fn read_body(resp: ureq::Response) -> Result<String, String> {
    let mut body = String::new();
    resp.into_reader()
        .take(MAX_BODY)
        .read_to_string(&mut body)
        .map_err(|e| format!("CIVITAI_NETWORK: {e}"))?;
    Ok(body)
}

fn finish(result: Result<ureq::Response, ureq::Error>, url: &str) -> Result<Value, String> {
    match result {
        Ok(resp) => {
            let body = read_body(resp)?;
            let value: Value = serde_json::from_str(&body)
                .map_err(|e| format!("CIVITAI_NETWORK: bad json from {}: {e}", redact(url)))?;
            if let Some(e) = wrapped_error(&value) {
                return Err(e);
            }
            Ok(value)
        }
        Err(ureq::Error::Status(code, resp)) => {
            let body = read_body(resp).unwrap_or_default();
            Err(request_error(code, &body))
        }
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

/// Civitai answers `429` with a Retry-After hint; one short pause is enough to
/// absorb the usual burst limit without showing the user an error.
fn with_retry<T>(mut call: impl FnMut() -> Result<T, String>) -> Result<T, String> {
    match call() {
        Err(e) if e.contains("CIVITAI_RATE_LIMIT") => {
            std::thread::sleep(Duration::from_millis(1500));
            call()
        }
        other => other,
    }
}

fn get(host: &str, path: &str, key: &str, domain: Option<&str>) -> Result<Value, String> {
    with_retry(|| {
        let url = format!("{host}{path}");
        let mut req = agent(domain)
            .get(&url)
            .set("Accept", "application/json")
            .set("x-client", "web")
            .set("Origin", host)
            .set("Referer", &format!("{host}/"))
            .set(
                "x-client-date",
                &chrono::Utc::now().timestamp_millis().to_string(),
            );
        if !key.is_empty() {
            req = req.set("Authorization", &format!("Bearer {key}"));
        }
        finish(req.call(), &url)
    })
}

fn post(
    host: &str,
    path: &str,
    key: &str,
    body: &Value,
    domain: Option<&str>,
) -> Result<Value, String> {
    with_retry(|| {
        let url = format!("{host}{path}");
        let mut req = agent(domain)
            .post(&url)
            .set("Accept", "application/json")
            .set("Content-Type", "application/json")
            .set("x-client", "web")
            .set("Origin", host)
            .set("Referer", &format!("{host}/"))
            .set(
                "x-client-date",
                &chrono::Utc::now().timestamp_millis().to_string(),
            );
        if !key.is_empty() {
            req = req.set("Authorization", &format!("Bearer {key}"));
        }
        finish(req.send_string(&body.to_string()), &url)
    })
}

// ---------------------------------------------------------------- profile

fn avatar_url(raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return String::new();
    }
    if raw.starts_with("http://") || raw.starts_with("https://") {
        return raw.to_string();
    }
    format!("{AVATAR_CDN}/{raw}/width=96,optimized=true/avatar.jpeg")
}

fn profile_from_me(value: &Value) -> Option<CivitaiProfile> {
    let obj = value.as_object()?;
    let id = obj.get("id").and_then(to_i64)?;
    let username = obj
        .get("username")
        .and_then(Value::as_str)
        .unwrap_or("Civitai user")
        .to_string();
    let avatar = obj
        .get("avatarUrl")
        .or_else(|| obj.get("avatar_url"))
        .or_else(|| obj.get("avatar"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    Some(CivitaiProfile {
        id,
        username,
        avatar_url: avatar_url(avatar),
    })
}

fn user_avatar(value: &Value, id: i64) -> Option<String> {
    let items = value.get("items").and_then(Value::as_array)?;
    let item = items.iter().find(|v| {
        v.get("id")
            .and_then(to_i64)
            .map(|x| x == id)
            .unwrap_or(false)
    })?;
    let raw = item
        .get("avatarUrl")
        .or_else(|| item.get("avatar_url"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    Some(avatar_url(raw))
}

fn fetch_profile(dir: &Path, domain: Option<&str>) -> Result<CivitaiProfile, String> {
    let key = api_key(dir);
    if key.is_empty() {
        return Err("CIVITAI_NO_TOKEN".to_string());
    }
    let host = host(domain);
    let me = get(host, "/api/v1/me", &key, domain)?;
    let mut profile = profile_from_me(&me).ok_or_else(|| "CIVITAI_AUTH".to_string())?;
    if profile.avatar_url.is_empty() {
        let path = format!("/api/v1/users?ids={}", profile.id);
        if let Ok(users) = get(host, &path, &key, domain) {
            if let Some(avatar) = user_avatar(&users, profile.id) {
                profile.avatar_url = avatar;
            }
        }
    }
    // Some accounts report `null` in `/api/v1/users`, while the site profile
    // still has a `profilePicture`; fall back to that before giving up.
    if profile.avatar_url.is_empty() && !profile.username.trim().is_empty() {
        profile.avatar_url = crate::browse::user_avatar_for(domain, &profile.username);
    }
    Ok(profile)
}

// ---------------------------------------------------------------- local avatar

fn stored_avatar(dir: &Path) -> Option<String> {
    crate::store::open(dir)
        .and_then(|c| crate::store::read_setting(&c, AVATAR_KEY))
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// A stored path only counts while the file is still on disk — a library moved
/// or tidied by hand must not leave the UI pointing at a missing picture.
fn local_avatar(dir: &Path) -> String {
    stored_avatar(dir)
        .filter(|rel| dir.join(rel).is_file())
        .unwrap_or_default()
}

fn drop_avatar_file(dir: &Path, rel: &str) {
    let path = dir.join(rel);
    // Only ever delete inside the avatars folder, never a path from elsewhere.
    if path.starts_with(dir.join(AVATAR_DIR)) {
        let _ = std::fs::remove_file(path);
    }
}

// ---------------------------------------------------------------- buzz

fn parse_balance(value: &Value) -> Option<BuzzBalance> {
    let payload = trpc_payload(value).unwrap_or(value);
    // The field names have been stable; tolerate the pools arriving inside a
    // wrapper object (`{account:{blue…}}`) by searching one level down.
    let obj = payload
        .as_object()
        .or_else(|| payload.get("account").and_then(Value::as_object))
        .or_else(|| payload.get("balance").and_then(Value::as_object))?;
    let blue = obj.get("blue").and_then(number_in)?;
    let green = obj.get("green").and_then(number_in)?;
    let yellow = obj.get("yellow").and_then(number_in)?;
    Some(BuzzBalance {
        blue,
        green,
        yellow,
    })
}

fn fetch_buzz(dir: &Path, domain: Option<&str>) -> Result<BuzzBalance, String> {
    let key = api_key(dir);
    if key.is_empty() {
        return Err("CIVITAI_NO_TOKEN".to_string());
    }
    let value = get(host(domain), "/api/trpc/buzz.getBuzzAccount", &key, domain)?;
    let balance = parse_balance(&value)
        .ok_or_else(|| "CIVITAI_NETWORK: unexpected Buzz payload".to_string())?;
    record_buzz(dir, &balance);
    Ok(balance)
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub async fn civitai_account(
    state: tauri::State<'_, crate::AppState>,
    domain: Option<String>,
) -> Result<AccountSnapshot, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || {
        let d = domain.as_deref();
        if api_key(&dir).is_empty() {
            return Ok(AccountSnapshot {
                has_token: false,
                profile: None,
                buzz: None,
                profile_error: None,
                buzz_error: None,
                daily_claimed_today: false,
                buzz_today: BuzzBalance::default(),
                local_avatar: local_avatar(&dir),
            });
        }
        let (profile, profile_error) = match fetch_profile(&dir, d) {
            Ok(p) => (Some(p), None),
            Err(e) => (None, Some(e)),
        };
        // An invalid key would fail every endpoint; the profile error already
        // explains it, so skip the second round-trip.
        let skip_buzz = profile_error
            .as_deref()
            .map(|e| e.contains("CIVITAI_AUTH") || e.contains("CIVITAI_NO_TOKEN"))
            .unwrap_or(false);
        let (buzz, buzz_error) = if skip_buzz {
            (None, None)
        } else {
            match fetch_buzz(&dir, d) {
                Ok(b) => (Some(b), None),
                Err(e) => (None, Some(e)),
            }
        };
        Ok(AccountSnapshot {
            has_token: true,
            profile,
            buzz,
            profile_error,
            buzz_error,
            daily_claimed_today: daily_claimed_today(&dir),
            buzz_today: read_buzz_today(&dir),
            local_avatar: local_avatar(&dir),
        })
    });
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

/// Copies a picture the user picked into `<library>/avatars`, squares it off
/// and remembers it. Returns the new library-relative path so the UI can swap
/// the image without refetching the whole account.
#[tauri::command]
pub fn civitai_set_local_avatar(
    state: tauri::State<'_, crate::AppState>,
    path: String,
) -> Result<String, String> {
    let dir = state.dir.clone();
    let src = Path::new(&path);
    if !src.is_file() {
        return Err("AVATAR_FILE: the picture could not be read".to_string());
    }
    let folder = dir.join(AVATAR_DIR);
    std::fs::create_dir_all(&folder).map_err(|e| format!("AVATAR_IO: {e}"))?;
    // A fresh name each time: the webview caches by URL, and the old file is
    // removed below, so the folder still holds exactly one avatar.
    let rel = format!("{AVATAR_DIR}/{}.webp", uuid::Uuid::new_v4());
    crate::images::write_avatar(src, &dir.join(&rel))?;
    let previous = stored_avatar(&dir);
    let conn = crate::store::open(&dir)?;
    crate::store::put_setting(&conn, AVATAR_KEY, &rel)?;
    if let Some(old) = previous {
        if old != rel {
            drop_avatar_file(&dir, &old);
        }
    }
    Ok(rel)
}

/// Forgets the local picture and deletes it, so the Civitai avatar shows again.
#[tauri::command]
pub fn civitai_clear_local_avatar(state: tauri::State<'_, crate::AppState>) -> Result<(), String> {
    let dir = state.dir.clone();
    if let Some(old) = stored_avatar(&dir) {
        drop_avatar_file(&dir, &old);
    }
    if let Ok(conn) = crate::store::open(&dir) {
        let _ = crate::store::put_setting(&conn, AVATAR_KEY, "");
    }
    Ok(())
}

#[tauri::command]
pub async fn civitai_claim_daily_boost(
    state: tauri::State<'_, crate::AppState>,
    domain: Option<String>,
) -> Result<ClaimResult, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || {
        let d = domain.as_deref();
        let key = api_key(&dir);
        if key.is_empty() {
            return Err("CIVITAI_NO_TOKEN".to_string());
        }
        let host = host(d);
        let body = json!({ "json": { "authed": true } });
        let claimed = post(host, "/api/trpc/buzz.claimDailyBoostReward", &key, &body, d);
        let (buzz, already_claimed) = match claimed {
            Ok(value) => {
                let buzz = find_number(&value, &["buzz", "points", "amount", "reward", "awarded"]);
                let already =
                    find_bool(&value, &["alreadyClaimed", "already_claimed"]).unwrap_or(false);
                (buzz, already)
            }
            Err(e) if e.contains("ALREADY_CLAIMED") => (None, true),
            Err(e) => return Err(e),
        };
        // Persist the claim so the button stays "Claimed today" after the
        // modal is reopened or the app restarts.
        mark_daily_claim(&dir);
        let balance = fetch_buzz(&dir, d).ok();
        Ok(ClaimResult {
            buzz,
            balance,
            already_claimed,
        })
    });
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

fn toggle_reaction(
    dir: &Path,
    entity_id: i64,
    entity_type: &str,
    reaction: &str,
    domain: Option<&str>,
) -> Result<ReactionResult, String> {
    let key = api_key(dir);
    if key.is_empty() {
        return Err("CIVITAI_NO_TOKEN".to_string());
    }
    let entity_type = entity_type.to_lowercase();
    if !ENTITY_TYPES.contains(&entity_type.as_str()) {
        return Err("CIVITAI_BAD_INPUT: entity_type".to_string());
    }
    if !REACTIONS.contains(&reaction) {
        return Err("CIVITAI_BAD_INPUT: reaction".to_string());
    }
    let body = json!({
        "json": {
            "entityId": entity_id,
            "entityType": entity_type,
            "reaction": reaction,
            "waitForPoints": true,
            "authed": true
        }
    });
    let value = post(
        host(domain),
        "/api/trpc/reaction.toggleWithPoints",
        &key,
        &body,
        domain,
    )?;
    Ok(ReactionResult {
        active: find_bool(&value, &["active", "reacted", "isReacted", "hasReacted"]),
        buzz: find_number(&value, &["points", "buzz", "amount", "reward", "awarded"]),
    })
}

#[tauri::command]
pub async fn civitai_toggle_reaction(
    state: tauri::State<'_, crate::AppState>,
    entity_id: i64,
    entity_type: String,
    reaction: String,
    domain: Option<String>,
) -> Result<ReactionResult, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || {
        toggle_reaction(&dir, entity_id, &entity_type, &reaction, domain.as_deref())
    });
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

/// Runs in a background thread: fetch the day's top images, then heart them one
/// by one. Progress goes out as `civitai-auto-react` events; no per-reaction
/// toast ever reaches the UI.
fn run_auto_react(app: &tauri::AppHandle, dir: &Path, domain: Option<&str>) {
    let ids = match crate::browse::auto_react_image_ids(dir, domain, AUTO_LIMIT) {
        Ok(ids) => ids,
        Err(e) => {
            {
                let mut job = auto_job();
                job.running = false;
                job.error = Some(e);
            }
            // Nothing happened at all, so let the user try again after fixing
            // the key or the connection.
            clear_auto_react(dir);
            emit_auto(app, dir);
            return;
        }
    };
    {
        let mut job = auto_job();
        job.total = u32::try_from(ids.len()).unwrap_or(AUTO_LIMIT);
    }
    if ids.is_empty() {
        {
            let mut job = auto_job();
            job.running = false;
        }
        clear_auto_react(dir);
        emit_auto(app, dir);
        return;
    }
    emit_auto(app, dir);
    // Baseline for the daily Buzz-gain ledger.
    let _ = fetch_buzz(dir, domain);

    let mut fatal: Option<String> = None;
    for (index, id) in ids.iter().enumerate() {
        if index > 0 {
            std::thread::sleep(AUTO_DELAY);
        }
        let result = toggle_reaction(dir, *id, "image", "Heart", domain);
        {
            let mut job = auto_job();
            job.done += 1;
            match result {
                Ok(_) => job.reacted += 1,
                Err(e) => {
                    job.failed += 1;
                    if e.contains("CIVITAI_AUTH")
                        || e.contains("CIVITAI_SCOPE")
                        || e.contains("CIVITAI_NO_TOKEN")
                        || e.contains("CIVITAI_RATE_LIMIT")
                    {
                        fatal = Some(e);
                    }
                }
            }
            if let Some(ref e) = fatal {
                job.error = Some(e.clone());
                job.running = false;
            }
        }
        emit_auto(app, dir);
        if fatal.is_some() {
            break;
        }
    }
    {
        let mut job = auto_job();
        job.running = false;
    }
    let _ = fetch_buzz(dir, domain);
    let reacted = auto_job().reacted;
    if reacted == 0 {
        clear_auto_react(dir);
    }
    emit_auto(app, dir);
}

/// Starts the daily auto-reaction run. Returns immediately; progress arrives
/// through the `civitai-auto-react` event.
#[tauri::command]
pub async fn civitai_auto_react(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    domain: Option<String>,
) -> Result<AutoReactStatus, String> {
    let dir = state.dir.clone();
    {
        let mut job = auto_job();
        if job.running {
            return Err("CIVITAI_AUTO_BUSY".to_string());
        }
        if api_key(&dir).is_empty() {
            return Err("CIVITAI_NO_TOKEN".to_string());
        }
        if auto_reacted_today(&dir) {
            return Err("CIVITAI_AUTO_USED".to_string());
        }
        job.running = true;
        job.done = 0;
        job.total = 0;
        job.reacted = 0;
        job.failed = 0;
        job.error = None;
    }
    mark_auto_react(&dir);
    let thread_app = app.clone();
    let thread_dir = dir.clone();
    std::thread::spawn(move || {
        run_auto_react(&thread_app, &thread_dir, domain.as_deref());
    });
    Ok(auto_status(&dir))
}

#[tauri::command]
pub fn civitai_auto_react_status(state: tauri::State<'_, crate::AppState>) -> AutoReactStatus {
    auto_status(&state.dir)
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_buzz_from_trpc_envelope() {
        let value = json!({
            "result": { "data": { "json": { "blue": 12, "green": 4, "yellow": 25 } } }
        });
        assert_eq!(
            parse_balance(&value),
            Some(BuzzBalance {
                blue: 12,
                green: 4,
                yellow: 25
            })
        );
    }

    #[test]
    fn reads_buzz_from_batched_envelope() {
        let value = json!([
            { "result": { "data": { "json": { "blue": 1, "green": 2, "yellow": 3 } } } }
        ]);
        assert_eq!(
            parse_balance(&value),
            Some(BuzzBalance {
                blue: 1,
                green: 2,
                yellow: 3
            })
        );
    }

    #[test]
    fn tolerates_string_pools() {
        let value = json!({ "result": { "data": { "json": { "blue": "7", "green": 0, "yellow": "18" } } } });
        assert_eq!(
            parse_balance(&value),
            Some(BuzzBalance {
                blue: 7,
                green: 0,
                yellow: 18
            })
        );
    }

    #[test]
    fn finds_reaction_points_and_state() {
        let value = json!({
            "result": { "data": { "json": {
                "active": true,
                "buzzTransaction": { "amount": 2 }
            } } }
        });
        assert_eq!(
            find_number(&value, &["points", "buzz", "amount", "reward", "awarded"]),
            Some(2)
        );
        assert_eq!(
            find_bool(&value, &["active", "reacted", "isReacted", "hasReacted"]),
            Some(true)
        );
    }

    #[test]
    fn normalizes_avatar_uuids() {
        assert_eq!(
            avatar_url("6046154e-6d32-4500-8772-602edb4a4600"),
            "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/6046154e-6d32-4500-8772-602edb4a4600/width=96,optimized=true/avatar.jpeg"
        );
        assert_eq!(
            avatar_url("https://example.com/a.png"),
            "https://example.com/a.png"
        );
        assert_eq!(avatar_url(""), "");
    }

    #[test]
    fn reads_me_payload() {
        let profile = profile_from_me(&json!({
            "id": 42,
            "username": "artist",
            "avatarUrl": "abc"
        }))
        .unwrap();
        assert_eq!(profile.id, 42);
        assert_eq!(profile.username, "artist");
        assert!(profile
            .avatar_url
            .ends_with("/abc/width=96,optimized=true/avatar.jpeg"));
    }

    #[test]
    fn classifies_errors() {
        assert_eq!(request_error(401, ""), "CIVITAI_AUTH");
        assert_eq!(request_error(403, ""), "CIVITAI_SCOPE");
        assert_eq!(request_error(429, ""), "CIVITAI_RATE_LIMIT");
        assert_eq!(
            request_error(400, "You already claimed today's reward"),
            "CIVITAI_ALREADY_CLAIMED"
        );
    }

    #[test]
    fn counts_only_positive_buzz_deltas() {
        let last = BuzzBalance {
            blue: 10,
            green: 5,
            yellow: 20,
        };
        let next = BuzzBalance {
            blue: 18,
            green: 3,
            yellow: 45,
        };
        assert_eq!(
            buzz_gain(Some(&last), &next),
            BuzzBalance {
                blue: 8,
                green: 0,
                yellow: 25
            }
        );
        assert_eq!(buzz_gain(None, &next), BuzzBalance::default());
    }

    #[test]
    fn compares_claim_dates_by_utc_day() {
        assert!(claimed_on(Some("2026-12-09"), "2026-12-09"));
        assert!(claimed_on(Some(" 2026-12-09 "), "2026-12-09"));
        assert!(!claimed_on(Some("2026-12-08"), "2026-12-09"));
        assert!(!claimed_on(Some(""), "2026-12-09"));
        assert!(!claimed_on(None, "2026-12-09"));
    }

    #[test]
    fn picks_the_first_user_avatar() {
        let value = json!({
            "items": [
                { "id": 1, "avatarUrl": "one" },
                { "id": 2, "avatarUrl": "two" }
            ]
        });
        assert!(user_avatar(&value, 2)
            .unwrap()
            .contains("/two/width=96,optimized=true/avatar.jpeg"));
        assert_eq!(user_avatar(&value, 3), None);
        let missing = json!({ "items": [{ "id": 4, "avatarUrl": null }] });
        assert_eq!(user_avatar(&missing, 4).unwrap(), "");
    }

    #[test]
    fn maps_wrapped_trpc_errors() {
        let unauthorized = json!({
            "error": { "json": { "message": "Please use the public API instead", "data": { "code": "UNAUTHORIZED", "httpStatus": 401 } } }
        });
        assert_eq!(
            wrapped_error(&unauthorized).as_deref(),
            Some("CIVITAI_AUTH")
        );

        let scope = json!({
            "error": { "json": { "message": "Missing scope BuzzRead", "data": { "code": "FORBIDDEN", "httpStatus": 403 } } }
        });
        assert_eq!(wrapped_error(&scope).as_deref(), Some("CIVITAI_SCOPE"));

        let rate = json!({
            "error": { "json": { "message": "Too many requests", "data": { "code": "TOO_MANY_REQUESTS", "httpStatus": 429 } } }
        });
        assert_eq!(wrapped_error(&rate).as_deref(), Some("CIVITAI_RATE_LIMIT"));

        let claimed = json!({
            "error": { "json": { "message": "You already claimed your reward" } }
        });
        assert_eq!(
            wrapped_error(&claimed).as_deref(),
            Some("CIVITAI_ALREADY_CLAIMED")
        );

        assert_eq!(wrapped_error(&json!({ "ok": true })), None);
    }

    #[test]
    fn reads_trpc_error_message() {
        let value = json!({
            "error": { "json": { "message": "Please use the public API instead", "data": { "code": "UNAUTHORIZED" } } }
        });
        assert_eq!(
            trpc_error_message(&value).unwrap(),
            "UNAUTHORIZED Please use the public API instead"
        );
    }

    #[test]
    fn redacts_token_in_logs() {
        assert_eq!(
            redact("https://x/api?token=secret"),
            "https://x/api?token=***"
        );
    }
}
