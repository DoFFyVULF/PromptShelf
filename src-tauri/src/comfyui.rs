//! "Open in ComfyUI": push a saved workflow into the running local ComfyUI
//! and open it in the browser.
//!
//! ComfyUI keeps user workflows under its server-side `workflows/` userdata
//! folder. Uploading the JSON there through the HTTP API works for both the
//! Portable server (8188) and ComfyUI Desktop (8000), regardless of where each
//! install keeps its user directory on disk. The workflow is placed in a
//! one-file folder named after the saved file, then the browser is sent to
//! `/?workflows=<folder>`, which the ComfyUI frontend opens directly as a tab.

use crate::models::{es, WorkflowInfo};
use rusqlite::OptionalExtension;
use serde_json::Value;
use std::path::Path;

/// Ports where a local ComfyUI listens: Portable first, then Desktop.
const COMFY_PORTS: [u16; 2] = [8188, 8000];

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

/// Reads the card's saved workflow JSON, uploads it to ComfyUI's userdata
/// workflows folder and returns the local URL that opens it as a tab.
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
    serde_json::from_str::<Value>(&body).map_err(|_| "WORKFLOW_INVALID".to_string())?;

    let probe = probe_agent();
    let port = find_comfy_port(&probe).ok_or_else(|| "COMFYUI_NOT_RUNNING".to_string())?;

    let stem = Path::new(&saved)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("workflow");
    let slug = workflow_slug(stem);
    // A dedicated folder per workflow makes `?workflows=<folder>` open exactly
    // this graph instead of every workflow previously sent from PromptShelf.
    let folder = format!("PromptShelf-{slug}");
    let filename = format!("{slug}.json");
    let encoded = format!("workflows%2F{folder}%2F{filename}");
    let url = format!("http://127.0.0.1:{port}/api/userdata/{encoded}?overwrite=true");

    upload_agent()
        .post(&url)
        .set("Content-Type", "application/json")
        .send_string(&body)
        .map_err(|_| "COMFYUI_UPLOAD_FAILED".to_string())?;

    Ok(format!("http://127.0.0.1:{port}/?workflows={folder}"))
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
    use super::workflow_slug;

    #[test]
    fn slug_is_safe_for_paths_and_query() {
        assert_eq!(workflow_slug("workflow-12345"), "workflow-12345");
        assert_eq!(workflow_slug("my workflow (2)"), "my-workflow-2");
        assert_eq!(workflow_slug("  ...  "), "workflow");
        assert_eq!(workflow_slug("a,b/c\\d"), "a-b-c-d");
        assert!(workflow_slug(&"x".repeat(200)).len() <= 64);
    }
}
