//! "Open in ComfyUI": push a saved workflow into the running local ComfyUI
//! and open it in the browser.
//!
//! ComfyUI keeps user files (and workflows) under its server-side userdata
//! folder, reachable through the HTTP API for both the Portable server (8188)
//! and ComfyUI Desktop (8000), regardless of where each install stores its user
//! directory on disk.
//!
//! Current ComfyUI frontends open `/?workflows=<folder>` directly, but older
//! frontends (1.51.x, paired with ComfyUI 0.35) have no workflow URL loader.
//! They also cannot load API-format graphs (`{id: {class_type, inputs}}`) from
//! the Workflows sidebar; only drag-and-drop / `loadApiJson` understands that
//! format. To support both, we place a tiny one-shot extension in the local
//! frontend's `extensions/` folder and open
//! `/?promptshelf=<userdata file>&...`; the extension waits for startup, fetches
//! the uploaded JSON, and loads it with `loadApiJson` or `loadGraphData`.

use crate::models::{es, WorkflowInfo};
use rusqlite::OptionalExtension;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Ports where a local ComfyUI listens: Portable first, then Desktop.
const COMFY_PORTS: [u16; 2] = [8188, 8000];
const EXTENSION_FILE: &str = "promptshelf.js";
const EXTENSION_JS: &str = include_str!("promptshelf_extension.js");

fn probe_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_millis(500))
        .timeout_read(std::time::Duration::from_millis(1500))
        .timeout_write(std::time::Duration::from_millis(1500))
        .build()
}

fn upload_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_millis(1500))
        .timeout_read(std::time::Duration::from_secs(8))
        .timeout_write(std::time::Duration::from_secs(8))
        .build()
}

/// First ComfyUI port that answers `/system_stats` with 200.
fn find_comfy_port(agent: &ureq::Agent) -> Option<u16> {
    COMFY_PORTS.into_iter().find(|port| {
        agent
            .get(&format!("http://127.0.0.1:{port}/system_stats"))
            .call()
            .map(|resp| resp.status() == 200)
            .unwrap_or(false)
    })
}

/// Slugs safe inside one ComfyUI userdata path segment and one URL query
/// value: ASCII alphanumerics, `-`, `_`; everything else collapses to `-`.
fn workflow_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let slug: String = out.trim_matches('-').chars().take(64).collect();
    if slug.is_empty() {
        "workflow".to_string()
    } else {
        slug
    }
}

/// Application/x-www-form-urlencoded-style escaping for one path segment or
/// query value (slashes are escaped too).
fn encode_uri_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Matches the frontend's `isApiJson`: a non-empty map whose values are all
/// nodes with a string `class_type` and an object `inputs`.
fn is_api_workflow(value: &Value) -> bool {
    let Some(nodes) = value.as_object() else {
        return false;
    };
    !nodes.is_empty()
        && nodes.values().all(|node| {
            let Some(node) = node.as_object() else {
                return false;
            };
            node.get("class_type").and_then(Value::as_str).is_some()
                && node.get("inputs").and_then(Value::as_object).is_some()
        })
}

fn get_json(agent: &ureq::Agent, url: &str) -> Option<Value> {
    let resp = agent.get(url).call().ok()?;
    if resp.status() != 200 {
        return None;
    }
    serde_json::from_str(&resp.into_string().ok()?).ok()
}

fn fetch_extensions(agent: &ureq::Agent, port: u16) -> Vec<String> {
    get_json(agent, &format!("http://127.0.0.1:{port}/extensions"))
        .and_then(|v| {
            v.as_array().map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect()
            })
        })
        .unwrap_or_default()
}

fn web_root_from_logs(agent: &ureq::Agent, port: u16) -> Option<PathBuf> {
    let logs = get_json(
        agent,
        &format!("http://127.0.0.1:{port}/internal/logs"),
    )?;
    let logs = logs.as_str()?;
    for line in logs.lines() {
        let Some((_, rest)) = line.split_once("web root:") else {
            continue;
        };
        // Strip any ANSI reset/colour tail emitted by the logger.
        let path = rest.split('\x1b').next().unwrap_or(rest).trim();
        if path.is_empty() {
            continue;
        }
        let candidate = PathBuf::from(path);
        if candidate.join("index.html").is_file() {
            return Some(candidate);
        }
    }
    None
}

fn add_site_packages_candidates(root: &Path, out: &mut Vec<PathBuf>) {
    let pkg = |site_packages: PathBuf| {
        site_packages
            .join("comfyui_frontend_package")
            .join("static")
    };
    out.push(pkg(root.join("Lib").join("site-packages")));
    out.push(pkg(root.join("lib").join("site-packages")));

    let lib = root.join("lib");
    if let Ok(entries) = std::fs::read_dir(&lib) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with("python") {
                out.push(pkg(entry.path().join("site-packages")));
            }
        }
    }
}

struct ComfyPaths {
    web_roots: Vec<PathBuf>,
    custom_nodes: Vec<PathBuf>,
}

fn comfy_paths(agent: &ureq::Agent, port: u16) -> ComfyPaths {
    let mut web_roots = Vec::new();
    if let Some(root) = web_root_from_logs(agent, port) {
        web_roots.push(root);
    }

    let mut custom_nodes = Vec::new();
    if let Some(paths) = get_json(
        agent,
        &format!("http://127.0.0.1:{port}/internal/folder_paths"),
    ) {
        if let Some(items) = paths.get("custom_nodes").and_then(Value::as_array) {
            for item in items {
                let Some(path) = item.as_str() else {
                    continue;
                };
                let custom = PathBuf::from(path);
                let Some(base) = custom.parent() else {
                    continue;
                };
                custom_nodes.push(custom.clone());

                let mut roots: Vec<PathBuf> = Vec::new();
                if let Some(parent) = base.parent() {
                    for name in [
                        "python_embeded",
                        "python_embedded",
                        "python",
                        "venv",
                        ".venv",
                        "env",
                        ".env",
                    ] {
                        roots.push(parent.join(name));
                    }
                    roots.push(parent.to_path_buf());
                }
                for name in ["venv", ".venv", "env", ".env"] {
                    roots.push(base.join(name));
                }
                roots.push(base.to_path_buf());

                for root in roots {
                    add_site_packages_candidates(&root, &mut web_roots);
                }
            }
        }
    }

    let mut seen = std::collections::HashSet::new();
    web_roots.retain(|path| seen.insert(path.clone()));
    let mut seen = std::collections::HashSet::new();
    custom_nodes.retain(|path| seen.insert(path.clone()));
    ComfyPaths {
        web_roots,
        custom_nodes,
    }
}

fn write_extension_file(dir: &Path) -> Option<PathBuf> {
    let file = dir.join(EXTENSION_FILE);
    std::fs::write(&file, EXTENSION_JS).ok()?;
    Some(file)
}

/// Installs the one-shot loader extension where the running ComfyUI frontend
/// will pick it up on its next page load, and verifies `/extensions` lists it.
/// The frontend's own `extensions/` folder is preferred; an already-served
/// custom node `web/` folder is only a fallback when the frontend package path
/// cannot be located.
fn ensure_extension(agent: &ureq::Agent, port: u16) -> Result<(), String> {
    let paths = comfy_paths(agent, port);

    for root in &paths.web_roots {
        if !root.join("index.html").is_file() {
            continue;
        }
        let ext_dir = root.join("extensions");
        if !ext_dir.is_dir() && std::fs::create_dir_all(&ext_dir).is_err() {
            continue;
        }
        let Some(file) = write_extension_file(&ext_dir) else {
            continue;
        };
        let listed = fetch_extensions(agent, port)
            .iter()
            .any(|path| path == "/extensions/promptshelf.js");
        if listed {
            return Ok(());
        }
        let _ = std::fs::remove_file(file);
    }

    for custom_nodes in &paths.custom_nodes {
        let Ok(entries) = std::fs::read_dir(custom_nodes) else {
            continue;
        };
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path().join("web"))
            .filter(|web| web.is_dir())
            .collect();
        dirs.sort();

        for web in dirs {
            let node_name = web
                .parent()
                .and_then(|dir| dir.file_name())
                .and_then(|name| name.to_str())
                .unwrap_or("");
            let before = fetch_extensions(agent, port);
            let Some(file) = write_extension_file(&web) else {
                continue;
            };
            let after = fetch_extensions(agent, port);
            let expected = format!("/extensions/{node_name}/{EXTENSION_FILE}");
            let listed = after.iter().any(|path| path == &expected)
                || after
                    .iter()
                    .any(|path| path.ends_with("/promptshelf.js") && !before.contains(path));
            if listed {
                return Ok(());
            }
            let _ = std::fs::remove_file(file);
        }
    }

    Err("COMFYUI_EXTENSION_UNAVAILABLE".to_string())
}

fn upload_userdata(
    agent: &ureq::Agent,
    port: u16,
    relative_path: &str,
    body: &str,
) -> Result<(), String> {
    let url = format!(
        "http://127.0.0.1:{port}/api/userdata/{}?overwrite=true",
        encode_uri_component(relative_path)
    );
    let resp = agent
        .post(&url)
        .set("Content-Type", "application/json")
        .send_string(body)
        .map_err(|_| "COMFYUI_UPLOAD_FAILED".to_string())?;
    if resp.status() != 200 {
        return Err("COMFYUI_UPLOAD_FAILED".to_string());
    }
    Ok(())
}

/// Reads the card's saved workflow JSON, uploads it to ComfyUI's userdata
/// folder and returns the local URL that asks our extension to open it.
fn open_in_comfy_blocking(dir: &Path, card_id: &str) -> Result<String, String> {
    let conn = crate::store::open(dir)?;
    let summary: Option<String> = conn
        .query_row(
            "SELECT workflow_summary FROM cards WHERE id = ?1",
            rusqlite::params![card_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(es)?;
    let summary = summary.ok_or_else(|| "CARD_NOT_FOUND".to_string())?;
    let info: WorkflowInfo =
        serde_json::from_str(&summary).map_err(|_| "CIVITAI_NO_WORKFLOW".to_string())?;
    let saved = info
        .saved_file
        .filter(|p| !p.trim().is_empty())
        .ok_or_else(|| "WORKFLOW_NOT_SAVED".to_string())?;
    let body = std::fs::read_to_string(&saved).map_err(|_| "WORKFLOW_FILE_MISSING".to_string())?;
    let parsed: Value =
        serde_json::from_str(&body).map_err(|_| "WORKFLOW_INVALID".to_string())?;
    let api_format = is_api_workflow(&parsed);

    let probe = probe_agent();
    let port = find_comfy_port(&probe).ok_or_else(|| "COMFYUI_NOT_RUNNING".to_string())?;
    let agent = upload_agent();
    ensure_extension(&agent, port)?;

    let stem = Path::new(&saved)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("workflow");
    let slug = workflow_slug(stem);
    let display_name = {
        let trimmed = stem.trim();
        if trimmed.is_empty() {
            slug.clone()
        } else {
            trimmed.chars().take(80).collect()
        }
    };

    // UI-format graphs can be opened as a regular saved workflow from the
    // Workflows tab. API-format graphs are stored outside `workflows/` so the
    // sidebar does not list a file it cannot load; the extension hands them to
    // `loadApiJson` instead.
    let (userdata_path, workflow_path) = if api_format {
        (format!("promptshelf/{slug}.json"), None)
    } else {
        let folder = format!("PromptShelf-{slug}");
        let filename = format!("{slug}.json");
        (
            format!("workflows/{folder}/{filename}"),
            Some(format!("{folder}/{filename}")),
        )
    };
    upload_userdata(&agent, port, &userdata_path, &body)?;

    let mut query = vec![
        format!("promptshelf={}", encode_uri_component(&userdata_path)),
        format!("promptshelf_name={}", encode_uri_component(&display_name)),
    ];
    if let Some(path) = workflow_path {
        query.push(format!(
            "promptshelf_workflow={}",
            encode_uri_component(&path)
        ));
    }
    Ok(format!("http://127.0.0.1:{port}/?{}", query.join("&")))
}

/// Pushes the card's saved workflow into the running ComfyUI and opens it in
/// the default browser.
#[tauri::command]
pub async fn comfyui_open_workflow(
    state: tauri::State<'_, crate::AppState>,
    id: String,
) -> Result<(), String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || open_in_comfy_blocking(&dir, &id));
    let url = match handle.await {
        Ok(res) => res?,
        Err(e) => return Err(format!("COMFYUI_NETWORK: {e}")),
    };
    tauri_plugin_opener::open_url(&url, None::<&str>).map_err(es)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn slug_is_safe_for_paths_and_query() {
        assert_eq!(workflow_slug("workflow-12345"), "workflow-12345");
        assert_eq!(workflow_slug("my workflow (2)"), "my-workflow-2");
        assert_eq!(workflow_slug("  ...  "), "workflow");
        assert_eq!(workflow_slug("a,b/c\\d"), "a-b-c-d");
        assert!(workflow_slug(&"x".repeat(200)).len() <= 64);
    }

    #[test]
    fn uri_component_escapes_path_and_query_chars() {
        assert_eq!(
            encode_uri_component("promptshelf/my workflow.json"),
            "promptshelf%2Fmy%20workflow.json"
        );
        assert_eq!(encode_uri_component("a+b&c=d"), "a%2Bb%26c%3Dd");
    }

    #[test]
    fn detects_api_workflow_format() {
        let api = json!({
            "3": { "class_type": "KSampler", "inputs": { "steps": 12 } },
            "4": { "class_type": "UNETLoader", "inputs": { "unet_name": "x" } }
        });
        assert!(is_api_workflow(&api));

        let ui = json!({ "nodes": [], "links": [], "version": 0.4 });
        assert!(!is_api_workflow(&ui));
        assert!(!is_api_workflow(&json!({})));
        assert!(!is_api_workflow(&json!({ "3": { "inputs": {} } })));
        assert!(!is_api_workflow(&json!([1, 2, 3])));
    }

    #[test]
    fn extension_script_targets_promptshelf_query() {
        assert!(EXTENSION_JS.contains("promptshelf"));
        assert!(EXTENSION_JS.contains("loadApiJson"));
    }
}
