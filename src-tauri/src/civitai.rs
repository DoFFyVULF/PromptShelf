//! Import from CivitAI: image URL → staged photo + prefilled card data.
//!
//! Uses the public (no-auth) REST API; a stored API key is only used as a
//! retry when the anonymous request comes back empty (region/NSFW gating).
//! Everything goes over blocking HTTP on a worker thread so the UI stays
//! responsive.

use crate::images;
use crate::models::{
    es, CivitaiImport, CivitaiLoraImport, Lora, MetaItem, PasteImageResult, WorkflowInfo,
    WorkflowNode,
};
use rusqlite::OptionalExtension;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::time::Duration;

const MAX_LORAS: usize = 24; // mirrors cards::clean_loras / LoraEditor
const MAX_META_ROWS: usize = 24;
const MAX_TAGS: usize = 40;
const MAX_RESOLVE_REQUESTS: usize = 12;
const MAX_IMAGE_BYTES: u64 = 48 * 1024 * 1024;

// ---------------------------------------------------------------- link

type LinkKind = &'static str; // "images" | "posts"

fn parse_link(raw: &str) -> Result<(LinkKind, String), String> {
    let s = raw.trim();
    let without_scheme = s.split("://").last().unwrap_or(s);
    let mut host_rest = without_scheme.splitn(2, '/');
    let host = host_rest.next().unwrap_or("").to_ascii_lowercase();
    let rest = host_rest.next().unwrap_or("");
    if host != "civitai.com" && host != "civitai.red" && !host.ends_with(".civitai.com") {
        return Err("CIVITAI_URL".to_string());
    }
    // only compare the path; drop query/hash
    let path = rest.split(['?', '#']).next().unwrap_or("");
    let segs: Vec<&str> = path.split('/').filter(|x| !x.is_empty()).collect();
    for i in 0..segs.len().saturating_sub(1) {
        let kind = if segs[i] == "images" {
            "images"
        } else if segs[i] == "posts" {
            "posts"
        } else {
            continue;
        };
        let id = segs[i + 1];
        if !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) {
            return Ok((kind, id.to_string()));
        }
    }
    Err("CIVITAI_URL".to_string())
}

// ---------------------------------------------------------------- http

pub(crate) fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(60))
        .user_agent("PromptShelf/0.1")
        .build()
}

fn get_json(
    agent: &ureq::Agent,
    path: &str,
    api_key: Option<&str>,
) -> Result<Option<Value>, String> {
    let mut req = agent.get(&format!("https://civitai.com{path}"));
    // The site's tRPC endpoints ("internal" API) reject third-party callers with
    // a 401 unless the request looks like it comes from civitai.com itself —
    // the gate reads the Origin/Referer host (createContext.ts →
    // isAllowedOriginRequest). Sending the site's own Origin unlocks them,
    // anonymous and with a key alike.
    req = req.set("Origin", "https://civitai.com");
    if let Some(k) = api_key {
        req = req.set("Authorization", &format!("Bearer {k}"));
    }
    match req.call() {
        Ok(resp) => {
            let mut body = String::new();
            resp.into_reader()
                .take(8 * 1024 * 1024)
                .read_to_string(&mut body)
                .map_err(|e| format!("CIVITAI_NETWORK: {e}"))?;
            let v: Value = serde_json::from_str(&body)
                .map_err(|e| format!("CIVITAI_NETWORK: bad json: {e}"))?;
            Ok(Some(v))
        }
        // 404 (deleted), 401/403 (gated) → treat as "not available"
        Err(ureq::Error::Status(404, _)) | Err(ureq::Error::Status(401, _))
        | Err(ureq::Error::Status(403, _)) => Ok(None),
        Err(e) => Err(format!("CIVITAI_NETWORK: {e}")),
    }
}

fn get_bytes(agent: &ureq::Agent, url: &str) -> Result<Vec<u8>, String> {
    let resp = agent
        .get(url)
        .call()
        .map_err(|e| format!("CIVITAI_NETWORK: {e}"))?;
    let mut bytes = Vec::new();
    resp.into_reader()
        .take(MAX_IMAGE_BYTES)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("CIVITAI_NETWORK: {e}"))?;
    Ok(bytes)
}

/// The parked-import download only ever receives photo URLs that came out of
/// a CivitAI API response, but re-check the host anyway: the command must not
/// become a generic "fetch anything" primitive for the webview.
fn parse_image_url(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    let secure = s.starts_with("https://");
    let host = s
        .split("://")
        .nth(1)
        .unwrap_or("")
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let civitai = host == "civitai.com"
        || host == "civitai.red"
        || host.ends_with(".civitai.com")
        || host.ends_with(".civitai.red");
    if !secure || !civitai {
        return Err("CIVITAI_NO_IMAGE".to_string());
    }
    Ok(s.to_string())
}

/// Downloads the photo of a promptless import once the user picks "save anyway".
fn download_image(raw: &str) -> Result<PasteImageResult, String> {
    let url = parse_image_url(raw)?;
    let bytes = get_bytes(&agent(), &url)?;
    if bytes.is_empty() {
        return Err("CIVITAI_NO_IMAGE".to_string());
    }
    images::save_temp_image_dyn(&bytes)
}

// ---------------------------------------------------------------- json helpers

/// Scalar → display string. Strings trimmed, numbers without float noise.
fn scalar(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        let s = s.trim();
        return if s.is_empty() { None } else { Some(s.to_string()) };
    }
    if let Some(n) = v.as_i64() {
        return Some(n.to_string());
    }
    if let Some(n) = v.as_u64() {
        return Some(n.to_string());
    }
    if let Some(n) = v.as_f64() {
        return Some(if n.fract().abs() < f64::EPSILON {
            format!("{}", n as i64)
        } else {
            format!("{n}")
        });
    }
    None
}

fn pick(meta: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| meta.get(k).and_then(scalar))
}

/// Numeric lora weight ("1", "0.85", "-0.5"); integers drop the trailing ".0".
fn weight_of(part: &str) -> Option<String> {
    let t = part.trim();
    let f: f64 = t.parse().ok()?;
    if !f.is_finite() {
        return None;
    }
    Some(if f.fract().abs() < f64::EPSILON {
        format!("{}", f as i64)
    } else {
        format!("{f}")
    })
}

/// A1111/ComfyUI prompt lora tags: <lora:name:weight>, <lora:name:path:weight>,
/// also the xA "lyra" spelling. Works on byte-identical ASCII-lowercase copy.
pub(crate) fn parse_lora_tags(prompt: &str) -> Vec<Lora> {
    let low = prompt.to_ascii_lowercase();
    let mut out: Vec<Lora> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for marker in ["<lora:", "<lyra:"] {
        let mut from = 0usize;
        while out.len() < MAX_LORAS {
            let Some(rel) = low[from..].find(marker) else { break };
            let start = from + rel + marker.len();
            let Some(rel_end) = low[start..].find('>') else { break };
            let end = start + rel_end;
            let chunk = &prompt[start..end];
            let parts: Vec<&str> = chunk.split(':').collect();
            if let Some(name) = parts.first().map(|n| n.trim()).filter(|n| !n.is_empty() && n.len() <= 64) {
                let value = parts.iter().rev().find_map(|p| weight_of(p)).unwrap_or_else(|| "1".to_string());
                if seen.insert(name.to_lowercase()) {
                    out.push(Lora { name: name.to_string(), value, url: None, kind: None });
                }
            }
            from = end + 1;
        }
    }
    out
}

/// One model-version resolved through the API: what the model is ("lora",
/// "lycoris", "checkpoint", …), its display name, the strength it was used
/// with and the model page link behind it.
struct ResolvedVersion {
    id: i64,
    kind: String,
    name: String,
    value: String,
    url: Option<String>,
    /// Base model family reported by the model-version API ("" when unknown).
    base_model: String,
}

/// Resolve a model-version id: the response carries the model's type (which
/// separates loras from checkpoints/upscalers — the current `civitaiResources`
/// entries no longer say what they are), its display name and, via the
/// top-level `modelId`, the page link. The nested `model` object has no `id`.
/// One small request each.
fn resolve_version(
    agent: &ureq::Agent,
    api_key: Option<&str>,
    id: i64,
    value: &str,
) -> Option<ResolvedVersion> {
    let v = get_json(agent, &format!("/api/v1/model-versions/{id}"), api_key).ok()??;
    let model = v.get("model")?;
    let kind = model.get("type").and_then(scalar).unwrap_or_default().to_lowercase();
    let name = model
        .get("name")
        .and_then(scalar)
        .or_else(|| v.get("name").and_then(scalar))?;
    let mid = v
        .get("modelId")
        .and_then(|i| i.as_i64())
        .or_else(|| model.get("id").and_then(|i| i.as_i64()));
    let url = mid.map(|mid| format!("https://civitai.com/models/{mid}?modelVersionId={id}"));
    let base_model = v.get("baseModel").and_then(scalar).unwrap_or_default();
    Some(ResolvedVersion { id, kind, name, value: value.to_string(), url, base_model })
}

/// "urn:air:sdxl:lora:civitai:120723@145907" → ("lora", 120723, 145907).
/// On-site generations name their Model/resources with these URNs; the type
/// and both ids ride inside, zero extra requests.
fn parse_resource_urn(urn: &str) -> Option<(&str, i64, i64)> {
    let segs: Vec<&str> = urn.trim().split(':').collect();
    if segs.len() != 6 || segs[0] != "urn" || segs[1] != "air" || segs[4] != "civitai" {
        return None;
    }
    let (mid, vid) = segs[5].split_once('@')?;
    Some((segs[3], mid.parse().ok()?, vid.parse().ok()?))
}

/// Every model-version id the image meta references, deduplicated, ordered so
/// the likely loras resolve first (the request budget is limited): typed
/// lora/lycoris entries, then untyped ones (the current CivitAI shape omits
/// the type; the resolve response tells lora from checkpoint), then the rest
/// (checkpoints, upscalers — needed for the checkpoint fallback).
fn version_candidates(meta: &Value) -> Vec<(i64, Option<String>)> {
    let mut typed: Vec<(i64, Option<String>)> = Vec::new();
    let mut untyped: Vec<(i64, Option<String>)> = Vec::new();
    let mut other: Vec<(i64, Option<String>)> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    if let Some(arr) = meta.get("civitaiResources").and_then(|r| r.as_array()) {
        for r in arr {
            let Some(id) = r.get("modelVersionId").and_then(|v| v.as_i64()) else { continue };
            let ty = r.get("type").and_then(|t| t.as_str()).map(|t| t.to_ascii_lowercase());
            let slot = match ty.as_deref() {
                None => &mut untyped,
                Some(t) if matches!(t, "lora" | "lycoris" | "locon") => &mut typed,
                Some(_) => &mut other,
            };
            if seen.insert(id) {
                slot.push((id, r.get("weight").and_then(scalar)));
            }
        }
    }
    // additionalResources rides beside civitaiResources on on-site
    // generations; its URN names carry type + ids for free
    if let Some(arr) = meta.get("additionalResources").and_then(|r| r.as_array()) {
        for r in arr {
            let Some(urn) = r.get("name").and_then(|n| n.as_str()) else { continue };
            let Some((ty, _, id)) = parse_resource_urn(urn) else { continue };
            if !matches!(ty, "lora" | "lycoris" | "locon") {
                continue;
            }
            if seen.insert(id) {
                typed.push((id, r.get("strength").and_then(scalar)));
            }
        }
    }
    typed.extend(untyped);
    typed.extend(other);
    typed
}

/// Resolve every candidate through the model-versions API (budget-capped);
/// entries that fail (deleted, gated) are skipped.
fn resolve_versions(agent: &ureq::Agent, api_key: Option<&str>, meta: &Value) -> Vec<ResolvedVersion> {
    let mut out: Vec<ResolvedVersion> = Vec::new();
    let mut requests = 0usize;
    for (id, weight) in version_candidates(meta) {
        if requests >= MAX_RESOLVE_REQUESTS {
            break;
        }
        requests += 1;
        let Some(r) = resolve_version(agent, api_key, id, weight.as_deref().unwrap_or("1")) else {
            continue;
        };
        if !out.iter().any(|e| e.name.eq_ignore_ascii_case(&r.name)) {
            out.push(r);
        }
    }
    out
}

fn is_lora_kind(kind: &str) -> bool {
    matches!(kind, "lora" | "lycoris" | "locon")
}

/// Appends the non-lora resources (upscalers, embeddings, workflows, …) from
/// the resolved list, skipping checkpoints (a card field of their own) and
/// names already present. Kind travels on the entry so the UI can split the
/// sections; the shared `loras` list keeps the stored shape unchanged.
fn push_other_resources(loras: &mut Vec<Lora>, resolved: &[ResolvedVersion]) {
    for r in resolved {
        if loras.len() >= MAX_LORAS {
            return;
        }
        if is_lora_kind(&r.kind) || r.kind == "checkpoint" {
            continue;
        }
        if loras.iter().any(|l| l.name.eq_ignore_ascii_case(&r.name)) {
            continue;
        }
        loras.push(Lora {
            name: r.name.clone(),
            value: r.value.clone(),
            url: r.url.clone(),
            kind: Some(r.kind.clone()),
        });
    }
}

fn loras_from_resources(meta: &Value) -> Vec<Lora> {
    let mut out: Vec<Lora> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(arr) = meta.get("resources").and_then(|r| r.as_array()) {
        for r in arr {
            if out.len() >= MAX_LORAS {
                break;
            }
            if r.get("type").and_then(|t| t.as_str()) != Some("lora") {
                continue;
            }
            let Some(name) = r.get("name").and_then(scalar).filter(|n| n.len() <= 64) else {
                continue;
            };
            if seen.insert(name.to_lowercase()) {
                out.push(Lora {
                    name,
                    value: r.get("weight").and_then(scalar).unwrap_or_else(|| "1".to_string()),
                    url: None,
                    kind: None,
                });
            }
        }
    }
    out
}

/// "Other metadata": the curated generation parameters in a stable order,
/// then any leftover scalar keys from importers we don't know.
fn other_meta(meta: &Value, item: &Value) -> Vec<MetaItem> {
    let mut rows: Vec<MetaItem> = Vec::new();
    if rows.len() < MAX_META_ROWS {
        if let Some(v) = pick(meta, &["seed", "Seed"]) {
            rows.push(MetaItem { k: "Seed".to_string(), v });
        }
    }
    if rows.len() < MAX_META_ROWS {
        if let Some(v) = pick(meta, &["steps", "Steps"]) {
            rows.push(MetaItem { k: "Steps".to_string(), v });
        }
    }
    if rows.len() < MAX_META_ROWS {
        if let Some(v) = pick(meta, &["sampler", "Sampler", "sampler_name"]) {
            rows.push(MetaItem { k: "Sampler".to_string(), v });
        }
    }
    if rows.len() < MAX_META_ROWS {
        if let Some(v) = pick(meta, &["cfgScale", "CFG scale", "cfg_scale", "Guidance"]) {
            rows.push(MetaItem { k: "CFG".to_string(), v });
        }
    }
    let w = pick(meta, &["width"]).unwrap_or_else(|| item.get("width").and_then(scalar).unwrap_or_default());
    let h = pick(meta, &["height"]).or_else(|| item.get("height").and_then(scalar)).unwrap_or_default();
    if !w.is_empty() && !h.is_empty() && rows.len() < MAX_META_ROWS {
        rows.push(MetaItem { k: "Size".to_string(), v: format!("{w} × {h}") });
    }
    if rows.len() < MAX_META_ROWS {
        if let Some(v) = pick(meta, &["Model hash", "model_hash"]) {
            rows.push(MetaItem { k: "Model hash".to_string(), v });
        }
    }
    if rows.len() < MAX_META_ROWS {
        if let Some(v) = pick(meta, &["VAE", "vae"]) {
            rows.push(MetaItem { k: "VAE".to_string(), v });
        }
    }
    if rows.len() < MAX_META_ROWS {
        if let Some(v) = pick(meta, &["Version", "version", "ComfyUI"]) {
            rows.push(MetaItem { k: "Version".to_string(), v });
        }
    }

    // leftovers: scalar values only, both casings consumed above
    let named: HashSet<&str> = [
        "prompt", "negativePrompt", "negative", "Negative prompt", "uc", "negative_prompt", "Model", "resources", "civitaiResources", "seed", "Seed",
        "steps", "Steps", "sampler", "Sampler", "sampler_name", "cfgScale", "CFG scale",
        "cfg_scale", "Guidance", "width", "height", "Model hash", "model_hash", "VAE", "vae",
        "Version", "version", "ComfyUI", "id",
    ]
    .into_iter()
    .collect();
    if let Some(obj) = meta.as_object() {
        for (k, v) in obj {
            if rows.len() >= MAX_META_ROWS {
                break;
            }
            if named.contains(k.as_str()) || !v.is_string() && !v.is_number() {
                continue;
            }
            let Some(v) = scalar(v) else { continue };
            let v = if v.len() > 120 { format!("{}…", &v[..117]) } else { v };
            rows.push(MetaItem { k: k.to_string(), v });
        }
    }
    rows
}

// ---------------------------------------------------------------- workflow

/// CivitAI embeds the ComfyUI graph as a JSON **string** under `meta.comfy`
/// (newer payloads may hand the object over directly). Returns the parsed
/// `{ prompt, workflow }` envelope.
pub(crate) fn comfy_graph(meta: &Value) -> Option<Value> {
    match meta.get("comfy")? {
        Value::String(s) => serde_json::from_str(s).ok(),
        v @ Value::Object(_) => Some(v.clone()),
        _ => None,
    }
}

/// Utility/annotation nodes that would drown out the real graph in the
/// summary — they still count towards the total node count.
fn is_note_node(kind: &str) -> bool {
    matches!(kind, "MarkdownNote" | "Note" | "Reroute")
}

/// Node class → occurrences, biggest first, notes/reroutes filtered out.
pub(crate) fn node_type_counts(graph: &Value) -> Vec<WorkflowNode> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    if let Some(nodes) = graph.get("nodes").and_then(|n| n.as_array()) {
        for node in nodes {
            if let Some(kind) = node.get("type").and_then(|t| t.as_str()) {
                if !kind.is_empty() {
                    *counts.entry(kind.to_string()).or_default() += 1;
                }
            }
        }
    } else if let Some(prompt) = graph.as_object() {
        // API-format graph: `{ "3": { class_type, inputs } }`
        for node in prompt.values() {
            if let Some(kind) = node.get("class_type").and_then(|t| t.as_str()) {
                if !kind.is_empty() {
                    *counts.entry(kind.to_string()).or_default() += 1;
                }
            }
        }
    }

    let mut out: Vec<WorkflowNode> = counts
        .into_iter()
        .filter(|(name, _)| !is_note_node(name))
        .map(|(name, count)| WorkflowNode { name, count })
        .collect();
    out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));
    out.truncate(8);
    out
}

/// Readable file-name base: the prompt's first words in kebab-case, or the
/// image id when the prompt has no ASCII text (Cyrillic, emoji…).
fn workflow_title(prompt: &str, image_id: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in prompt.chars().take(160) {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        format!("workflow-{image_id}")
    } else {
        trimmed.to_string()
    }
}

/// Compact summary of the embedded ComfyUI graph: node/link/group counts and
/// the node-class breakdown. Only this lands in the DB — the graph itself is
/// fetched again on demand by `civitai_workflow_save`.
fn workflow_summary_of(meta: &Value, image_id: &str, prompt: &str) -> Option<WorkflowInfo> {
    let comfy = comfy_graph(meta)?;
    let graph = comfy
        .get("workflow")
        .filter(|w| w.is_object())
        .or_else(|| comfy.get("prompt").filter(|p| p.is_object()))?;

    let node_count = graph
        .get("nodes")
        .and_then(|n| n.as_array())
        .map(|n| n.len())
        .or_else(|| graph.as_object().map(|o| o.len()))
        .unwrap_or(0);
    if node_count == 0 {
        return None;
    }
    let link_count = graph
        .get("links")
        .and_then(|l| l.as_array())
        .map(|l| l.len())
        .unwrap_or(0);
    let group_count = graph
        .get("groups")
        .and_then(|g| g.as_array())
        .map(|g| g.len())
        .unwrap_or(0);

    Some(WorkflowInfo {
        engine: "ComfyUI".to_string(),
        node_count,
        link_count,
        group_count,
        node_types: node_type_counts(graph),
        image_id: image_id.to_string(),
        title: workflow_title(prompt, image_id),
        saved_file: None,
    })
}

// ---------------------------------------------------------------- flow

/// The image page's resource panel is served by tRPC `image.getGenerationData`:
/// unlike the REST meta it lists EVERY resource — embeddings and workflows
/// included — with display name, type and both ids already resolved. Map its
/// entries onto ResolvedVersion; same name dedupe as the per-version resolve.
fn parse_generation_resources(v: &Value) -> Vec<ResolvedVersion> {
    let arr = v
        .pointer("/result/data/json/resources")
        .and_then(|r| r.as_array())
        .or_else(|| v.pointer("/result/data/resources").and_then(|r| r.as_array()));
    let Some(arr) = arr else { return Vec::new() };
    let shared_base = v
        .pointer("/result/data/json/baseModel")
        .and_then(scalar)
        .unwrap_or_default();
    let mut out: Vec<ResolvedVersion> = Vec::new();
    for r in arr {
        let Some(name) = r.get("modelName").and_then(scalar) else { continue };
        let Some(id) = r
            .get("modelVersionId")
            .and_then(|v| v.as_i64())
            .or_else(|| r.get("versionId").and_then(|v| v.as_i64()))
        else {
            continue;
        };
        let kind = r.get("modelType").and_then(scalar).unwrap_or_default().to_lowercase();
        let url = r
            .get("modelId")
            .and_then(|v| v.as_i64())
            .map(|mid| format!("https://civitai.com/models/{mid}?modelVersionId={id}"));
        let value = r.get("strength").and_then(scalar).unwrap_or_else(|| "1".to_string());
        let base_model = r
            .get("baseModel")
            .and_then(scalar)
            .unwrap_or_else(|| shared_base.clone());
        if !out.iter().any(|e| e.name.eq_ignore_ascii_case(&name)) {
            out.push(ResolvedVersion { id, kind, name, value, url, base_model });
        }
    }
    out
}

/// One tRPC request for the full resource list; empty on any failure so the
/// caller falls back to resolving the REST meta version ids.
fn generation_resources(agent: &ureq::Agent, api_key: Option<&str>, image_id: &str) -> Vec<ResolvedVersion> {
    // the tRPC input schema is `id: z.number()` — a string id fails validation
    let Ok(id) = image_id.parse::<i64>() else {
        return Vec::new();
    };
    let input = serde_json::json!({ "json": { "id": id } });
    let Ok(input) = serde_json::to_string(&input) else {
        return Vec::new();
    };
    let path = format!("/api/trpc/image.getGenerationData?input={}", pct_encode(&input));
    match get_json(agent, &path, api_key) {
        Ok(Some(v)) => parse_generation_resources(&v),
        _ => Vec::new(),
    }
}

/// `/images?withMeta=true` wraps the generation data one level deeper:
///   item.meta = { id: <imageId>, meta: { seed, prompt, resources, … } }
/// Older payloads keep the flat shape, so unwrap only when the envelope is seen.
fn meta_view(item: &Value) -> Option<&Value> {
    let m = item.get("meta")?;
    if m.get("meta").is_some() && m.get("id").is_some() {
        m.get("meta")
    } else {
        Some(m)
    }
}

fn fetch_image_item(agent: &ureq::Agent, id: &str, api_key: &str) -> Result<Value, String> {
    let path = format!("/api/v1/images?imageId={id}&withMeta=true&nsfw=X");
    let first = get_json(agent, &path, None)?;
    let mut item = first
        .as_ref()
        .and_then(|v| v.get("items"))
        .and_then(|i| i.as_array())
        .and_then(|a| a.first().cloned());
    // Anonymous fetch can come back empty on NSFW/region filtering — the key lifts it.
    if item.is_none() && !api_key.is_empty() {
        item = get_json(agent, &path, Some(api_key))?
            .and_then(|v| v.get("items").and_then(|i| i.as_array()).and_then(|a| a.first().cloned()));
    }
    item.ok_or_else(|| "CIVITAI_NOT_FOUND".to_string())
}

fn pct_encode(s: &str) -> String {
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

/// The image page's "Tags" panel = post tags + community-voted/automated tags,
/// served by `tag.getVotableTags`. Anonymous tRPC gets 401 "use the public API"
/// UNLESS the request carries the site's own Origin header (see get_json), so
/// this works without an API key. Silently degrades on errors.
fn votable_tags(agent: &ureq::Agent, api_key: Option<&str>, image_id: &str) -> Vec<String> {
    // The tRPC input schema is `id: z.number()` — a string id fails validation.
    let Ok(id) = image_id.parse::<i64>() else {
        return Vec::new();
    };
    let input = serde_json::json!({ "json": { "type": "image", "id": id } });
    let Ok(input) = serde_json::to_string(&input) else {
        return Vec::new();
    };
    let path = format!("/api/trpc/tag.getVotableTags?input={}", pct_encode(&input));
    let Ok(Some(v)) = get_json(agent, &path, api_key) else {
        return Vec::new();
    };
    // tRPC + superjson envelope: {"result":{"data":{"json":[tags…],"meta":…}}}
    let arr = v
        .pointer("/result/data/json")
        .and_then(|j| j.as_array())
        .or_else(|| v.pointer("/result/data").and_then(|d| d.as_array()))
        .or_else(|| v.as_array());
    let Some(arr) = arr else { return Vec::new() };
    let mut out = Vec::new();
    for t in arr.iter().take(MAX_TAGS) {
        if let Some(name) = t.get("name").and_then(scalar) {
            out.push(name);
        }
    }
    out
}

fn run(data_dir: &std::path::Path, url: &str) -> Result<CivitaiImport, String> {
    let (kind, id) = parse_link(url)?;
    // exact duplicate origin: re-importing the same link later is detected
    // before the image is even downloaded
    let source_key = crate::dedup::civitai_key(kind, &id);
    let agent = agent();
    let api_key: String = crate::store::open(data_dir)
        .and_then(|c| crate::store::read_civitai_key(&c))
        .unwrap_or_default();

    let mut post: Option<Value> = None;

    // post link → take the first image of that post
    let image_id = if kind == "posts" {
        let p = get_json(&agent, &format!("/api/v1/posts/{id}"), option_key(&api_key))?
            .ok_or_else(|| "CIVITAI_NOT_FOUND".to_string())?;
        let first_img = p
            .get("images")
            .and_then(|i| i.as_array())
            .and_then(|a| a.first())
            .and_then(|i| i.get("id").and_then(|v| v.as_i64()));
        let Some(img_id) = first_img else {
            return Err("CIVITAI_NO_IMAGE".to_string());
        };
        post = Some(p);
        img_id.to_string()
    } else {
        id.clone()
    };

    let item = fetch_image_item(&agent, &image_id, &api_key)?;
    let meta = meta_view(&item).unwrap_or(&Value::Null);

    let prompt = meta
        .get("prompt")
        .and_then(scalar)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    // CivitAI stores the negative under different keys depending on the
    // importer: "negativePrompt" is the common A1111/Forge casing, snake_case
    // and "Negative prompt" occur too; "uc" is NovelAI's unconditional prompt.
    let negative_prompt = pick(
        meta,
        &["negativePrompt", "negative_prompt", "Negative prompt", "negative", "uc"],
    )
    .map(|s| s.trim().to_string())
    .unwrap_or_default();

    // LoRAs: prompt tags first (no requests), then the resolved resource list
    // (the resolve response tells lora from checkpoint — the meta entries no
    // longer carry a reliable type), finally the legacy "resources" list. When
    // the tags came from the prompt, the resolved resources are still used to
    // attach page links — names are the join key.
    // The page's own resource list (getGenerationData) is the primary source:
    // it already carries embeddings and workflows, which the REST meta omits.
    // The per-version meta resolve stays as the fallback for gated/deleted data.
    let mut resolved = generation_resources(&agent, option_key(&api_key), &image_id);
    if resolved.is_empty() {
        resolved = resolve_versions(&agent, option_key(&api_key), meta);
    }
    let mut loras = parse_lora_tags(&prompt);
    if loras.is_empty() {
        loras = resolved
            .iter()
            .filter(|r| is_lora_kind(&r.kind))
            .map(|r| Lora { name: r.name.clone(), value: r.value.clone(), url: r.url.clone(), kind: None })
            .collect();
        if loras.is_empty() {
            loras = loras_from_resources(meta);
        }
    } else {
        for l in loras.iter_mut() {
            let tag = l.name.to_lowercase();
            for r in resolved.iter().filter(|r| is_lora_kind(&r.kind)) {
                let Some(url) = &r.url else { continue };
                let key = r.name.to_lowercase();
                // exact, or containment on the shorter side (file names carry
                // the model name plus version suffixes)
                let joined = tag.contains(&key) || key.contains(&tag);
                if tag == key || (joined && key.len().min(tag.len()) >= 4) {
                    l.url = Some(url.clone());
                    break;
                }
            }
        }
    }

    // Other CivitAI resources (upscalers, embeddings, workflows, …) ride in
    // the same list tagged with their type; the checkpoint is a card field of
    // its own and is skipped.
    push_other_resources(&mut loras, &resolved);

    // Checkpoint: A1111-style meta "Model" — a plain name, or a URN on on-site
    // generations ("urn:air:sdxl:checkpoint:civitai:140272@1697082") which
    // resolves to the display name; the URN's checkpoint is normally among the
    // resources, so this usually costs nothing extra.
    let model_field = meta.get("Model").and_then(scalar).unwrap_or_default();
    let mut checkpoint_vid: Option<i64> = None;
    let mut checkpoint = match parse_resource_urn(&model_field) {
        Some(("checkpoint", _, vid)) => {
            checkpoint_vid = Some(vid);
            match resolved
                .iter()
                .find(|r| r.id == vid && r.kind == "checkpoint")
                .map(|r| r.name.clone())
            {
                Some(name) => name,
                None => resolve_version(&agent, option_key(&api_key), vid, "1")
                    .filter(|r| r.kind == "checkpoint")
                    .map(|r| r.name)
                    .unwrap_or_default(),
            }
        }
        _ => model_field,
    };
    if checkpoint.is_empty() {
        if let Some(r) = resolved.iter().find(|r| r.kind == "checkpoint") {
            checkpoint = r.name.clone();
            checkpoint_vid = Some(r.id);
        }
    }

    // Base model family: free from the image meta when present, otherwise
    // read from the checkpoint's version (already resolved or one lookup).
    let mut base_model = meta
        .get("baseModel")
        .and_then(scalar)
        .unwrap_or_default();
    if base_model.is_empty() {
        if let Some(vid) = checkpoint_vid {
            if let Some(r) = resolved.iter().find(|r| r.id == vid && r.kind == "checkpoint") {
                base_model = r.base_model.clone();
            }
            if base_model.is_empty() {
                if let Some(r) = resolve_version(&agent, option_key(&api_key), vid, "1")
                    .filter(|r| r.kind == "checkpoint")
                {
                    base_model = r.base_model;
                }
            }
        }
    }

    // Tags: the post carries the uploader's tags; the extra community-voted
    // tags shown on the image page need an API key (tRPC is gated otherwise).
    let mut tags: Vec<String> = Vec::new();
    let post = match post {
        Some(p) => Some(p),
        None => item
            .get("postId")
            .and_then(|v| v.as_i64())
            .and_then(|pid| get_json(&agent, &format!("/api/v1/posts/{pid}"), None).ok())
            .flatten(),
    };
    let tags_arr = post
        .as_ref()
        .and_then(|p| p.get("tags"))
        .and_then(|t| t.as_array())
        .cloned();
    if let Some(tags_arr) = tags_arr {
        for t in tags_arr.iter().take(MAX_TAGS) {
            if let Some(name) = t.get("name").and_then(scalar) {
                tags.push(name);
            }
        }
    }
    if tags.len() < MAX_TAGS {
        let mut seen: HashSet<String> = tags.iter().map(|s| s.to_lowercase()).collect();
        for name in votable_tags(&agent, option_key(&api_key), &image_id) {
            if tags.len() >= MAX_TAGS {
                break;
            }
            if seen.insert(name.to_lowercase()) {
                tags.push(name);
            }
        }
    }

    // author: image username → post user
    let author = item
        .get("username")
        .and_then(scalar)
        .or_else(|| item.get("user").and_then(|u| u.get("username")).and_then(scalar))
        .or_else(|| {
            post.as_ref()
                .and_then(|p| p.get("user"))
                .and_then(|u| u.get("username"))
                .and_then(scalar)
        })
        .unwrap_or_default();

    let meta_rows = other_meta(meta, &item);
    let workflow = workflow_summary_of(meta, &image_id, &prompt);

    let url_img = item
        .get("url")
        .and_then(scalar)
        .ok_or_else(|| "CIVITAI_NO_IMAGE".to_string())?;

    // A page without generation data has no prompt to offer. Keep the photo on
    // the site for now: the import parks behind a "save anyway" choice in the
    // UI, and only a confirmed save pays for the download.
    let no_prompt = prompt.is_empty();
    let image = if no_prompt {
        None
    } else {
        let bytes = get_bytes(&agent, &url_img)?;
        if bytes.is_empty() {
            return Err("CIVITAI_NO_IMAGE".to_string());
        }
        Some(images::save_temp_image_dyn(&bytes)?)
    };

    Ok(CivitaiImport {
        image,
        preview_url: Some(url_img),
        no_prompt,
        prompt,
        negative_prompt,
        author,
        checkpoint,
        base_model,
        loras,
        tags,
        meta: meta_rows,
        workflow,
        source_key: Some(source_key),
    })
}

fn option_key(k: &str) -> Option<&str> {
    if k.is_empty() {
        None
    } else {
        Some(k)
    }
}

// ---------------------------------------------------------------- model pages (LoRA shelf)

/// Primary/category tag for the blue badge, keyed the same way CivitAI label
/// its model cards, "character" being the badge users see most.
const PRIMARY_TAG_ORDER: [&str; 6] = ["character", "style", "concept", "clothing", "poses", "tool"];
const MAX_USAGE_TIPS: usize = 12;
const MAX_TRIGGER_WORDS: usize = 24;
/// Hard ceiling for preview images per lora import (the "all" setting value).
const MAX_PREVIEWS: usize = 24;

/// Model links: `/models/<id>` and `/models/<id>/<slug>`, optional
/// `?modelVersionId=` pinning the version. Accepts civitai.com/.red hosts.
fn parse_model_link(raw: &str) -> Result<(String, Option<i64>), String> {
    let s = raw.trim();
    let without_scheme = s.split("://").last().unwrap_or(s);
    let mut host_rest = without_scheme.splitn(2, '/');
    let host = host_rest.next().unwrap_or("").to_ascii_lowercase();
    let rest = host_rest.next().unwrap_or("");
    if host != "civitai.com" && host != "civitai.red" && !host.ends_with(".civitai.com") {
        return Err("CIVITAI_URL".to_string());
    }
    let path = rest.split(['?', '#']).next().unwrap_or("");
    let segs: Vec<&str> = path.split('/').filter(|x| !x.is_empty()).collect();
    let model = segs.get(0).copied().unwrap_or("");
    if model != "models" {
        return Err("CIVITAI_URL".to_string());
    }
    let id = segs.get(1).copied().unwrap_or("");
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
        return Err("CIVITAI_URL".to_string());
    }
    let version = rest
        .split_once('?')
        .and_then(|(_, q)| q.split('&').find(|p| p.starts_with("modelVersionId=")))
        .and_then(|p| p.strip_prefix("modelVersionId="))
        .and_then(|v| v.split(['&', '#']).next())
        .and_then(|v| v.parse::<i64>().ok());
    Ok((id.to_string(), version))
}

/// CivitAI descriptions arrive as pre-rendered HTML from their markdown
/// pipeline. We keep the rich structure (headings, lists, highlighted spans,
/// code, links) but enforce our own allow-list: only the tags the shelf
/// styles, href/src limited to safe schemes, and a `style` attribute reduced
/// to author colouring on any tag (`<font color>` is kept as-is). Everything
/// else is escaped into visible text. Hand-typed descriptions (no tags) are
/// wrapped into paragraphs the same way.
pub fn sanitize_rich_html(html: &str) -> String {
    use std::borrow::Cow;
    use std::collections::HashMap;

    let tags: HashSet<&str> = [
        "a", "p", "br", "b", "strong", "i", "em", "u", "s", "del", "ins", "span", "code", "pre",
        "blockquote", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead",
        "tbody", "tr", "th", "td", "hr", "sup", "sub", "kbd", "mark", "small", "img", "center",
        "details", "summary", "dl", "dt", "dd", "font",
    ]
    .into_iter()
    .collect();

    let mut tag_attrs: HashMap<&str, HashSet<&str>> = HashMap::new();
    tag_attrs.insert("a", ["href"].into_iter().collect());
    tag_attrs.insert("img", ["src", "alt", "title"].into_iter().collect());
    tag_attrs.insert("span", ["style"].into_iter().collect());
    tag_attrs.insert("td", ["align"].into_iter().collect());
    tag_attrs.insert("th", ["align"].into_iter().collect());
    tag_attrs.insert("font", ["color"].into_iter().collect());

    let schemes: HashSet<&str> = ["https", "http", "mailto"].into_iter().collect();

    let cleaned = ammonia::Builder::new()
        .tags(tags)
        .tag_attributes(tag_attrs)
        .generic_attributes(["style"].into_iter().collect())
        .url_schemes(schemes)
        .link_rel(Some("noopener noreferrer"))
        .attribute_filter(|_element: &str, attribute: &str, value: &str| {
            // ammonia's attribute filter overrides the allow-list for every
            // attribute, so pass everything else through untouched and only
            // prune `style` down to author colouring declarations
            if attribute == "style" {
                let kept: Vec<&str> = value
                    .split(';')
                    .map(str::trim)
                    .filter(|decl| {
                        let prop = decl.split(':').next().unwrap_or("").trim().to_ascii_lowercase();
                        matches!(
                            prop.as_str(),
                            "color" | "background-color" | "font-weight" | "font-style" | "text-decoration"
                        )
                    })
                    .collect();
                (!kept.is_empty()).then(|| Cow::Owned(kept.join("; ")))
            } else {
                Some(Cow::Borrowed(value))
            }
        })
        .clean(html)
        .to_string();

    if cleaned.contains("<p") || cleaned.contains("<br") || cleaned.contains("<li") {
        return cleaned;
    }
    // Plain text: every line becomes its own paragraph.
    let paragraphs: String = cleaned
        .split('\n')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("<p>{s}</p>"))
        .collect();
    paragraphs
}

/// Usage tips on the LoRA page ("Strength: 1.5") come from the version's
/// settings block. Real values are generation strengths around 0.1–3.0; a
/// few legacy rows store them ×100 (strength 90 → 0.9), so only values above
/// 3 are scaled back. Skips and other settings stay as they are.
/// The labelled pairs are also used by the Explore model card, which renders
/// them as structured rows instead of pre-joined strings.
pub(crate) fn usage_tip_entries(version: &Value) -> Vec<(String, String)> {
    const KEYS: [(&str, &str); 8] = [
        ("strength", "Strength"),
        ("clipSkip", "Clip skip"),
        ("vae", "VAE"),
        ("vPerception", "Perception"),
        ("vPrecise", "Precision"),
        ("vCharacter", "Character"),
        ("vVelq", "Velocity"),
        ("vVelqFull", "Velocity (full)"),
    ];
    let Some(settings) = version.get("settings").and_then(|s| s.as_object()) else {
        return Vec::new();
    };
    let strength_num = |key: &str| -> Option<f64> {
        let f = settings.get(key)?.as_f64()?;
        Some(if f > 3.0 { f / 100.0 } else { f })
    };
    let strength_str = |key: &str| -> Option<String> { strength_num(key).map(|f| format!("{f}")) };
    let mut out: Vec<(String, String)> = Vec::new();
    if let Some(s) = strength_str("strength") {
        out.push(("Strength".to_string(), s));
    }
    if out.len() > MAX_USAGE_TIPS {
        out.truncate(MAX_USAGE_TIPS);
    }
    for (key, label) in KEYS {
        if out.len() >= MAX_USAGE_TIPS {
            break;
        }
        if key == "strength" {
            continue;
        }
        let Some(v) = settings.get(key) else { continue };
        let Some(s) = scalar(v) else { continue };
        let display: String = match v.as_f64() {
            Some(f) if key.starts_with("vVelq") && f > 3.0 => {
                format!("{}", f / 100.0)
            }
            _ => s,
        };
        if display.is_empty() {
            continue;
        }
        out.push((label.to_string(), display));
    }
    // leftovers, scalar values we don't model
    if out.len() < MAX_USAGE_TIPS {
        for (k, v) in settings {
            if out.len() >= MAX_USAGE_TIPS {
                break;
            }
            if KEYS.iter().any(|(known, _)| *known == k.as_str())
                || matches!(k.as_str(), "id" | "minStrength" | "maxStrength")
            {
                continue;
            }
            if let Some(s) = scalar(v) {
                out.push((k.clone(), s));
            }
        }
    }
    out
}

fn usage_tips_of(version: &Value) -> Vec<String> {
    usage_tip_entries(version)
        .into_iter()
        .map(|(label, value)| format!("{label}: {value}"))
        .collect()
}

/// The site's tRPC model payload lists versions in page order; pair the REST
/// version we already picked with its richer twin by id (never by position,
/// because the two endpoints may order versions differently).
pub(crate) fn trpc_version<'a>(detail: &'a Value, rest_version: &Value) -> Option<&'a Value> {
    let list = detail.get("modelVersions").and_then(|v| v.as_array())?;
    match rest_version.get("id").and_then(Value::as_i64) {
        Some(id) => list
            .iter()
            .find(|v| v.get("id").and_then(Value::as_i64) == Some(id)),
        None => list.first(),
    }
}

fn trained_words_of(version: &Value) -> Vec<String> {
    version
        .get("trainedWords")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(scalar).collect())
        .unwrap_or_default()
}

/// The blue badge tag: the first "category" tag CivitAI itself shows this way
/// ("character", "style", …), falling back to the model type label.
fn primary_tag_of(model: &Value, tags: &[String]) -> Option<String> {
    for want in PRIMARY_TAG_ORDER {
        if tags.iter().any(|t| t.eq_ignore_ascii_case(want)) {
            return Some(want.to_string());
        }
    }
    model.get("type").and_then(scalar).map(|t| t.to_lowercase())
}

// ---------------------------------------------------------------- hash lookup (installed files)

/// One hit from CivitAI's public by-hash endpoint. The endpoint returns the
/// model version only (no description/usage tips); those are fetched with
/// [`run_model`] at import time.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct HashLookupFound {
    pub model_id: i64,
    pub version_id: i64,
    pub model_name: String,
    pub version_name: String,
    pub model_type: String,
    pub base_model: String,
    pub trained_words: Vec<String>,
    pub image_count: usize,
    pub preview_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum HashLookup {
    Found(HashLookupFound),
    NotFound,
}

/// Parse a `/api/v1/model-versions/by-hash/<sha256>` response body.
pub(crate) fn parse_hash_lookup(v: &Value) -> Result<HashLookup, String> {
    let model = v.get("model");
    let model_id = v
        .get("modelId")
        .and_then(Value::as_i64)
        .or_else(|| model.and_then(|m| m.get("id")).and_then(Value::as_i64));
    let version_id = v.get("id").and_then(Value::as_i64);
    let (Some(model_id), Some(version_id)) = (model_id, version_id) else {
        return Err("CIVITAI_NETWORK: unexpected by-hash response".to_string());
    };
    let version_name = v.get("name").and_then(scalar).unwrap_or_default();
    let model_name = model
        .and_then(|m| m.get("name"))
        .and_then(scalar)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| version_name.clone());
    let model_type = model
        .and_then(|m| m.get("type"))
        .and_then(scalar)
        .unwrap_or_default();
    let base_model = v.get("baseModel").and_then(scalar).unwrap_or_default();
    let trained_words = trained_words_of(v);
    let images = v.get("images").and_then(|i| i.as_array());
    let image_count = images.map(|a| a.len()).unwrap_or(0);
    let preview_url = images.and_then(|a| {
        a.iter()
            .filter(|im| im.get("type").and_then(scalar).as_deref() != Some("video"))
            .find_map(|im| im.get("url").and_then(scalar))
    });
    Ok(HashLookup::Found(HashLookupFound {
        model_id,
        version_id,
        model_name,
        version_name,
        model_type,
        base_model,
        trained_words,
        image_count,
        preview_url,
    }))
}

/// Public by-hash lookup (works without an API key). `404` means the file is
/// not on CivitAI; `429`/`5xx` are retried up to three times with backoff.
#[allow(dead_code)]
pub(crate) fn lookup_model_version_by_hash(
    data_dir: &std::path::Path,
    sha256: &str,
) -> Result<HashLookup, String> {
    let api_key = crate::store::open(data_dir)
        .and_then(|conn| crate::store::read_civitai_key(&conn))
        .unwrap_or_default();
    let agent = agent();
    lookup_model_version_by_hash_with(&agent, &api_key, sha256)
}

pub(crate) fn lookup_model_version_by_hash_with(
    agent: &ureq::Agent,
    api_key: &str,
    sha256: &str,
) -> Result<HashLookup, String> {
    let hash = sha256.trim().to_ascii_lowercase();
    if hash.is_empty() || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("CIVITAI_HASH_INVALID".to_string());
    }
    let url = format!("https://civitai.com/api/v1/model-versions/by-hash/{hash}");
    let key = api_key.trim();
    const RETRIES: usize = 3;
    let mut attempt = 0usize;
    loop {
        let mut req = agent.get(&url).set("Origin", "https://civitai.com");
        if !key.is_empty() {
            req = req.set("Authorization", &format!("Bearer {key}"));
        }
        match req.call() {
            Ok(resp) => {
                let mut body = String::new();
                resp.into_reader()
                    .take(8 * 1024 * 1024)
                    .read_to_string(&mut body)
                    .map_err(|e| format!("CIVITAI_NETWORK: {e}"))?;
                let v: Value = serde_json::from_str(&body)
                    .map_err(|e| format!("CIVITAI_NETWORK: bad json: {e}"))?;
                return parse_hash_lookup(&v);
            }
            Err(ureq::Error::Status(404, _)) => return Ok(HashLookup::NotFound),
            Err(ureq::Error::Status(code, _)) if code == 401 || code == 403 => {
                return Ok(HashLookup::NotFound)
            }
            Err(ureq::Error::Status(code, _)) if code == 429 || code >= 500 => {
                if attempt < RETRIES {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(350 * (1u64 << (attempt - 1))));
                    continue;
                }
                return Err(format!("CIVITAI_NETWORK: HTTP {code}"));
            }
            Err(e) => return Err(format!("CIVITAI_NETWORK: {e}")),
        }
    }
}

/// Model payload for the LoraShelf update check. Same public REST endpoint,
/// Origin header and optional bearer key as an import; `Ok(None)` means the
/// model is gone or gated (404/401/403), while `429`/5xx are retried twice
/// with backoff before giving up.
pub(crate) fn fetch_model_for_update(
    agent: &ureq::Agent,
    model_id: i64,
    api_key: &str,
) -> Result<Option<Value>, String> {
    if model_id <= 0 {
        return Ok(None);
    }
    let url = format!("https://civitai.com/api/v1/models/{model_id}");
    let key = api_key.trim();
    const RETRIES: usize = 2;
    let mut attempt = 0usize;
    loop {
        let mut req = agent.get(&url).set("Origin", "https://civitai.com");
        if !key.is_empty() {
            req = req.set("Authorization", &format!("Bearer {key}"));
        }
        match req.call() {
            Ok(resp) => {
                let mut body = String::new();
                resp.into_reader()
                    .take(8 * 1024 * 1024)
                    .read_to_string(&mut body)
                    .map_err(|e| format!("CIVITAI_NETWORK: {e}"))?;
                let v: Value = serde_json::from_str(&body)
                    .map_err(|e| format!("CIVITAI_NETWORK: bad json: {e}"))?;
                return Ok(Some(v));
            }
            Err(ureq::Error::Status(404, _))
            | Err(ureq::Error::Status(401, _))
            | Err(ureq::Error::Status(403, _)) => return Ok(None),
            Err(ureq::Error::Status(code, _)) if code == 429 || code >= 500 => {
                if attempt < RETRIES {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(350 * (1u64 << (attempt - 1))));
                    continue;
                }
                return Err(format!("CIVITAI_NETWORK: HTTP {code}"));
            }
            Err(e) => return Err(format!("CIVITAI_NETWORK: {e}")),
        }
    }
}

pub(crate) fn run_model(data_dir: &std::path::Path, url: &str) -> Result<CivitaiLoraImport, String> {
    let (model_id, version_id) = parse_model_link(url)?;
    let agent = agent();
    let (api_key, lora_previews): (String, u32) = crate::store::open(data_dir)
        .and_then(|c| {
            let key = crate::store::read_civitai_key(&c)?;
            let previews = crate::store::read_settings(&c)?.lora_previews;
            Ok((key, previews))
        })
        .unwrap_or_else(|_| (String::new(), 0));

    let path = format!("/api/v1/models/{model_id}");
    let mut model = get_json(&agent, &path, option_key(&api_key))?;
    // anonymous requests can be gated exactly like the image endpoints
    if model.is_none() && !api_key.is_empty() {
        model = get_json(&agent, &path, Some(api_key.as_str()))?;
    }
    let model = model.ok_or_else(|| "CIVITAI_NOT_FOUND".to_string())?;

    let versions = model
        .get("modelVersions")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if versions.is_empty() {
        return Err("CIVITAI_NOT_FOUND".to_string());
    }
    // the pinned version wins; otherwise the first one (the page's default,
    // and the one whose preview is on the model card)
    let version = version_id
        .and_then(|vid| versions.iter().find(|v| v.get("id").and_then(|x| x.as_i64()) == Some(vid)))
        .unwrap_or(versions.first().unwrap());
    // Origin key pins the exact version, not just the model: the same model
    // may be imported once per base-model variant (Moss, Krea 2, …).
    let source_key = version
        .get("id")
        .and_then(|x| x.as_i64())
        .map(|vid| crate::dedup::civitai_model_key(&model_id, vid))
        .unwrap_or_else(|| crate::dedup::civitai_key("model", &model_id));

    let name = model
        .get("name")
        .and_then(scalar)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "CIVITAI_NOT_FOUND".to_string())?;
    let base_model = version.get("baseModel").and_then(scalar).unwrap_or_default();
    let version_name = version.get("name").and_then(scalar).unwrap_or_default();
    let published_at = version.get("publishedAt").and_then(scalar).unwrap_or_default();
    // The public REST model response omits version settings and trainedWords;
    // the site's own tRPC payload (the one rendered into the model page's
    // __NEXT_DATA__) carries them. Fetch it as an enrichment: a tRPC outage or
    // rate limit only drops tips/triggers, never the import itself.
    let meta = model_id
        .parse::<i64>()
        .ok()
        .and_then(|id| crate::browse::fetch_model_trpc(id, &api_key).ok());
    let meta_version = meta
        .as_ref()
        .and_then(|detail| trpc_version(detail, version))
        .unwrap_or(version);
    let mut trigger_words = trained_words_of(meta_version);
    if trigger_words.is_empty() {
        trigger_words = trained_words_of(version);
    }
    let description = model
        .get("description")
        .and_then(|d| d.as_str())
        .map(sanitize_rich_html)
        .unwrap_or_default();
    let mut tags: Vec<String> = model
        .get("tags")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(scalar).collect())
        .unwrap_or_default();
    let primary_tag = primary_tag_of(&model, &tags);
    // the primary badge is shown separately; don't duplicate it in the chip row
    if let Some(pt) = &primary_tag {
        tags.retain(|t| !t.eq_ignore_ascii_case(pt));
    }
    tags.truncate(MAX_TAGS);

    let mut usage_tips = usage_tips_of(meta_version);
    if usage_tips.is_empty() && !std::ptr::eq(meta_version, version) {
        usage_tips = usage_tips_of(version);
    }

    // Previews: the version's sample images in page order, the first one
    // becoming the cover. Animated previews and the announcement videos
    // CivitAI mixes into the list can't be decoded as stills — that used to
    // kill the whole import; now each candidate is tried and failures are
    // skipped until the configured count is filled (0 = all of them).
    let candidates: Vec<String> = version
        .get("images")
        .and_then(|i| i.as_array())
        .map(|a| {
            a.iter()
                .filter(|im| im.get("type").and_then(scalar).as_deref() != Some("video"))
                .filter_map(|im| im.get("url").and_then(scalar))
                .collect()
        })
        .unwrap_or_default();
    let limit = if lora_previews == 0 {
        MAX_PREVIEWS
    } else {
        (lora_previews as usize).min(MAX_PREVIEWS)
    };
    let mut images: Vec<PasteImageResult> = Vec::new();
    for url_img in &candidates {
        if images.len() >= limit {
            break;
        }
        let Ok(bytes) = get_bytes(&agent, url_img) else {
            continue;
        };
        if bytes.is_empty() {
            continue;
        }
        if let Ok(image) = images::save_temp_image_dyn(&bytes) {
            images.push(image);
        }
    }

    Ok(CivitaiLoraImport {
        images,
        name,
        base_model,
        version_name,
        published_at,
        usage_tips,
        trigger_words: trigger_words.into_iter().take(MAX_TRIGGER_WORDS).collect(),
        description,
        primary_tag,
        tags,
        source_key: Some(source_key),
    })
}

// ---------------------------------------------------------------- base model backfill

/// Settings flag for the one-time legacy base-model backfill.
const BASE_MODEL_BACKFILL_KEY: &str = "base_model_backfill_v1";
/// Requests in flight while filling base models; kept low out of respect for
/// CivitAI's public API and rate limits.
const BACKFILL_WORKERS: usize = 4;

fn parse_meta_base_model(meta_json: &str) -> String {
    let Ok(Value::Array(rows)) = serde_json::from_str::<Value>(meta_json) else {
        return String::new();
    };
    for row in rows {
        let key = row.get("k").and_then(scalar).unwrap_or_default().to_ascii_lowercase();
        if matches!(key.as_str(), "basemodel" | "base model" | "base_model") {
            if let Some(v) = row.get("v").and_then(scalar) {
                return v;
            }
        }
    }
    String::new()
}

/// Base model family of a CivitAI image, read from the same generation-data
/// tRPC the importer uses. `Ok(None)` means the image has no public data
/// (deleted, gated, or no base model); `Err` is a transport failure.
fn image_base_model(
    agent: &ureq::Agent,
    api_key: Option<&str>,
    image_id: &str,
) -> Result<Option<String>, String> {
    let Ok(id) = image_id.parse::<i64>() else {
        return Ok(None);
    };
    let input = serde_json::json!({ "json": { "id": id } });
    let Ok(input) = serde_json::to_string(&input) else {
        return Ok(None);
    };
    let path = format!("/api/trpc/image.getGenerationData?input={}", pct_encode(&input));
    let Some(v) = get_json(agent, &path, api_key)? else {
        return Ok(None);
    };
    if let Some(base) = v.pointer("/result/data/json/baseModel").and_then(scalar) {
        return Ok(Some(base));
    }
    let resources = parse_generation_resources(&v);
    let base = resources
        .iter()
        .find(|r| r.kind == "checkpoint" && !r.base_model.is_empty())
        .or_else(|| resources.iter().find(|r| !r.base_model.is_empty()))
        .map(|r| r.base_model.clone())
        .unwrap_or_default();
    Ok((!base.is_empty()).then_some(base))
}

/// One-time upgrade: cards imported before base models were stored carry only
/// a checkpoint (the model file's name), which is not a model family. Fill
/// `base_model` from the import's own metadata, then from CivitAI's generation
/// data for the card's origin image. Grouped by checkpoint so a checkpoint
/// shared by many cards costs one request. Safe to call repeatedly; a settings
/// flag retires it once a full pass completed without transport errors.
pub fn backfill_card_base_models_inner(dir: &Path) -> Result<usize, String> {
    let conn = crate::store::open(dir)?;
    if crate::store::read_setting(&conn, BASE_MODEL_BACKFILL_KEY)?.as_deref() == Some("1") {
        return Ok(0);
    }

    struct Pending {
        id: String,
        source_key: Option<String>,
        checkpoint: String,
        meta_json: String,
    }
    let mut stmt = conn
        .prepare(
            "SELECT id, source_key, COALESCE(TRIM(checkpoint), ''), meta_json
             FROM cards WHERE TRIM(base_model) = ''",
        )
        .map_err(es)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Pending {
                id: r.get(0)?,
                source_key: r.get(1)?,
                checkpoint: r.get(2)?,
                meta_json: r.get(3)?,
            })
        })
        .map_err(es)?;
    let mut pending = Vec::new();
    for row in rows {
        pending.push(row.map_err(es)?);
    }
    drop(stmt);

    let mut updated = 0usize;
    let mut remote: Vec<Pending> = Vec::new();
    for p in pending {
        let base = parse_meta_base_model(&p.meta_json);
        if base.is_empty() {
            remote.push(p);
        } else {
            updated += conn
                .execute(
                    "UPDATE cards SET base_model = ?1 WHERE id = ?2 AND TRIM(base_model) = ''",
                    rusqlite::params![base, p.id],
                )
                .map_err(es)?;
        }
    }

    struct Group {
        images: Vec<String>,
        ids: Vec<String>,
    }
    let mut groups: Vec<Group> = Vec::new();
    let mut group_index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for p in remote {
        let Some(image_id) = p.source_key.as_deref().and_then(|s| s.strip_prefix("civitai:images:")) else {
            continue;
        };
        if image_id.is_empty() {
            continue;
        }
        let key = if p.checkpoint.is_empty() {
            format!("img:{image_id}")
        } else {
            format!("ckpt:{}", p.checkpoint.to_lowercase())
        };
        let idx = match group_index.get(&key) {
            Some(&i) => i,
            None => {
                let i = groups.len();
                groups.push(Group { images: Vec::new(), ids: Vec::new() });
                group_index.insert(key, i);
                i
            }
        };
        if !groups[idx].images.iter().any(|x| x == image_id) {
            groups[idx].images.push(image_id.to_string());
        }
        groups[idx].ids.push(p.id);
    }

    let mut any_network_error = false;
    if !groups.is_empty() {
        let api_key = crate::store::read_civitai_key(&conn).unwrap_or_default();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let network_error = std::sync::atomic::AtomicBool::new(false);
        let results: std::sync::Mutex<Vec<(Vec<String>, String)>> =
            std::sync::Mutex::new(Vec::new());
        let workers = BACKFILL_WORKERS.min(groups.len()).max(1);
        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    let agent = agent();
                    let key = option_key(&api_key);
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some(group) = groups.get(i) else { break };
                        let mut found = String::new();
                        for image_id in &group.images {
                            match image_base_model(&agent, key, image_id) {
                                Ok(Some(base)) => {
                                    found = base;
                                    break;
                                }
                                Ok(None) => {}
                                Err(_) => {
                                    // One flaky request must not strand the
                                    // remaining groups; the pass stays
                                    // unflagged so the next launch retries.
                                    network_error.store(true, std::sync::atomic::Ordering::Relaxed);
                                    break;
                                }
                            }
                        }
                        if !found.is_empty() {
                            results
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push((group.ids.clone(), found));
                        }
                    }
                });
            }
        });
        any_network_error = network_error.load(std::sync::atomic::Ordering::Relaxed);
        for (ids, base) in results.into_inner().unwrap_or_else(|e| e.into_inner()) {
            for id in ids {
                updated += conn
                    .execute(
                        "UPDATE cards SET base_model = ?1 WHERE id = ?2 AND TRIM(base_model) = ''",
                        rusqlite::params![base, id],
                    )
                    .map_err(es)?;
            }
        }
    }

    if !any_network_error {
        crate::store::put_setting(&conn, BASE_MODEL_BACKFILL_KEY, "1")?;
    }
    Ok(updated)
}

// ---------------------------------------------------------------- command

#[tauri::command]
pub async fn backfill_card_base_models(
    state: tauri::State<'_, crate::AppState>,
) -> Result<usize, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || {
        backfill_card_base_models_inner(&dir)
    });
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {}", es(e))),
    }
}

#[tauri::command]
pub async fn civitai_import(
    state: tauri::State<'_, crate::AppState>,
    url: String,
) -> Result<CivitaiImport, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || run(&dir, &url));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {}", es(e))),
    }
}

/// Parse-only duplicate pre-check: turns a pasted CivitAI link into its
/// origin key without any network traffic. Returns None for non-CivitAI
/// links, which simply opt out of duplicate detection.
#[tauri::command]
pub fn civitai_source_key(url: String) -> Option<String> {
    parse_link(&url).map(|(kind, id)| crate::dedup::civitai_key(kind, &id)).ok()
}

/// Second half of a promptless import: the page was parked with only its
/// remote preview visible, and the photo is fetched only after the user
/// decides to keep the card.
#[tauri::command]
pub async fn civitai_download(url: String) -> Result<PasteImageResult, String> {
    let handle = tauri::async_runtime::spawn_blocking(move || download_image(&url));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {}", es(e))),
    }
}

/// Where the graph lives for a card: the stored image id is authoritative;
/// legacy rows fall back to the origin key (posts resolve to their first image).
fn workflow_image_id(
    info: &WorkflowInfo,
    source_key: Option<&str>,
    agent: &ureq::Agent,
    api_key: Option<&str>,
) -> Option<String> {
    if !info.image_id.is_empty() {
        return Some(info.image_id.clone());
    }
    let sk = source_key?;
    if let Some(id) = sk.strip_prefix("civitai:images:") {
        return (!id.is_empty()).then(|| id.to_string());
    }
    let post_id = sk.strip_prefix("civitai:posts:")?;
    let post = get_json(agent, &format!("/api/v1/posts/{post_id}"), api_key).ok()??;
    post.get("images")
        .and_then(|i| i.as_array())
        .and_then(|a| a.first())
        .and_then(|i| i.get("id").and_then(|v| v.as_i64()))
        .map(|id| id.to_string())
}

/// Safe file-name base for a workflow JSON. Titles can arrive from a restored
/// PNG payload, so strip path separators and reserved file-name characters.
fn workflow_file_base(info: &WorkflowInfo) -> String {
    let image_id = info.image_id.trim();
    let image_id = if image_id.is_empty() { "unknown" } else { image_id };
    let fallback = format!("workflow-{image_id}");
    let title = info.title.trim().trim_end_matches(".json");
    let mut out = String::new();
    for ch in title.chars() {
        if out.len() >= 80 {
            break;
        }
        let bad = matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            || ch.is_control();
        out.push(if bad { ' ' } else { ch });
    }
    let out = out.trim().trim_matches('.').trim().to_string();
    if out.is_empty() {
        fallback
    } else {
        out
    }
}

/// Write a ComfyUI graph into `<library>/Workflows/<title>.json`. Same card +
/// same graph → the existing file is reused instead of stacking " (2)" copies.
pub(crate) fn write_workflow_json(
    dir: &Path,
    info: &WorkflowInfo,
    json: &str,
) -> Result<String, String> {
    let value: Value =
        serde_json::from_str(json).map_err(|e| format!("bad workflow JSON: {e}"))?;
    if !value.is_object() {
        return Err("CIVITAI_NO_WORKFLOW".to_string());
    }
    let pretty = serde_json::to_string_pretty(&value).map_err(es)?;
    let out_dir = dir.join("Workflows");
    std::fs::create_dir_all(&out_dir).map_err(es)?;
    let base = workflow_file_base(info);
    let mut path = out_dir.join(format!("{base}.json"));
    let mut n = 2u32;
    while path.exists() {
        if std::fs::read_to_string(&path).map(|s| s == pretty).unwrap_or(false) {
            return Ok(path.to_string_lossy().into_owned());
        }
        path = out_dir.join(format!("{base} ({n}).json"));
        n += 1;
    }
    std::fs::write(&path, pretty).map_err(es)?;
    Ok(path.to_string_lossy().into_owned())
}

/// Re-fetches the full ComfyUI graph from CivitAI and writes it into the
/// library's `Workflows` folder. The DB only ever holds the compact summary.
pub(crate) fn save_workflow(dir: &Path, card_id: &str) -> Result<String, String> {
    let conn = crate::store::open(dir)?;
    let row: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT workflow_summary, source_key FROM cards WHERE id = ?1",
            rusqlite::params![card_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(es)?;
    let api_key: String = crate::store::read_civitai_key(&conn).unwrap_or_default();
    let (summary, source_key) = row.ok_or_else(|| "CARD_NOT_FOUND".to_string())?;
    let mut info: WorkflowInfo =
        serde_json::from_str(&summary).map_err(|_| "CIVITAI_NO_WORKFLOW".to_string())?;
    drop(conn);

    let agent = agent();
    let image_id = workflow_image_id(&info, source_key.as_deref(), &agent, option_key(&api_key))
        .ok_or_else(|| "CIVITAI_NO_WORKFLOW".to_string())?;
    let item = fetch_image_item(&agent, &image_id, &api_key)?;
    let meta = meta_view(&item).ok_or_else(|| "CIVITAI_NO_WORKFLOW".to_string())?;
    let comfy = comfy_graph(meta).ok_or_else(|| "CIVITAI_NO_WORKFLOW".to_string())?;
    let graph = comfy
        .get("workflow")
        .filter(|w| w.is_object())
        .or_else(|| comfy.get("prompt").filter(|p| p.is_object()))
        .cloned()
        .ok_or_else(|| "CIVITAI_NO_WORKFLOW".to_string())?;
    let json = serde_json::to_string_pretty(&graph).map_err(es)?;

    let path = write_workflow_json(dir, &info, &json)?;
    record_saved_file(dir, card_id, &mut info, Path::new(&path));
    Ok(path)
}

/// Remember the saved JSON path on the card so the detail panel can offer
/// "open the Workflows folder" instead of downloading again.
fn record_saved_file(dir: &Path, card_id: &str, info: &mut WorkflowInfo, path: &Path) {
    info.saved_file = Some(path.to_string_lossy().into_owned());
    let Ok(conn) = crate::store::open(dir) else { return };
    if let Ok(summary) = serde_json::to_string(&info) {
        let _ = conn.execute(
            "UPDATE cards SET workflow_summary = ?1 WHERE id = ?2",
            rusqlite::params![summary, card_id],
        );
    }
}

/// On-demand "Download workflow (JSON)" action for a card's detail panel.
#[tauri::command]
pub async fn civitai_workflow_save(
    state: tauri::State<'_, crate::AppState>,
    id: String,
) -> Result<String, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || save_workflow(&dir, &id));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {}", es(e))),
    }
}

/// CivitAI **model page** import for the LoraShelf. Same background-thread
/// pipeline as the image import.
#[tauri::command]
pub async fn civitai_lora_import(
    state: tauri::State<'_, crate::AppState>,
    url: String,
) -> Result<CivitaiLoraImport, String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || run_model(&dir, &url));
    match handle.await {
        Ok(res) => res,
        Err(e) => Err(format!("CIVITAI_NETWORK: {}", es(e))),
    }
}

/// Link → origin key pre-check for the lora flow (models only). Only a pinned
/// `?modelVersionId=` can be resolved without the network; an unpinned link
/// gets its exact version key after the import fetch.
#[tauri::command]
pub fn civitai_lora_source_key(url: String) -> Option<String> {
    match parse_model_link(&url) {
        Ok((model_id, Some(version_id))) => Some(crate::dedup::civitai_model_key(&model_id, version_id)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::init_schema;

    #[test]
    fn parses_model_links() {
        assert_eq!(
            parse_model_link("https://civitai.com/models/2945627/bemyhero-finjax"),
            Ok(("2945627".to_string(), None))
        );
        assert_eq!(
            parse_model_link("https://civitai.com/models/2945627/bemyhero-finjax?modelVersionId=3335418"),
            Ok(("2945627".to_string(), Some(3335418)))
        );
        assert_eq!(parse_model_link("civitai.com/models/123"), Ok(("123".to_string(), None)));
        assert_eq!(parse_model_link("https://civitai.com/images/5"), Err("CIVITAI_URL".into()));
        assert_eq!(parse_model_link("https://civitai.com/models/"), Err("CIVITAI_URL".into()));
        // classic model pages carry no version id
        assert_eq!(parse_model_link("https://civitai.com/models/2945627/bemyhero-finjax?notif=1&x=2"), Ok(("2945627".to_string(), None)));
    }

    #[test]
    fn lora_source_key_pins_the_version() {
        // different versions of one model must not collide as duplicates
        assert_eq!(
            civitai_lora_source_key(
                "https://civitai.red/models/2151066/hela?modelVersionId=3129534".into()
            ),
            Some("civitai:model:2151066:3129534".into())
        );
        assert_eq!(
            civitai_lora_source_key("https://civitai.com/models/2151066/hela".into()),
            None
        );
        assert_eq!(civitai_lora_source_key("https://civitai.com/images/5".into()), None);
    }

    #[test]
    fn accepts_only_civitai_image_hosts() {
        assert!(parse_image_url(
            "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/abc/original=true/385_00001_.jpeg"
        )
        .is_ok());
        assert!(parse_image_url("https://civitai.red/pic.jpg").is_ok());
        assert!(parse_image_url("https://example.com/pic.jpg").is_err());
        assert!(parse_image_url("https://civitai.com.evil.example/pic.jpg").is_err());
        assert!(parse_image_url("file:///etc/passwd").is_err());
        assert!(parse_image_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn sanitizes_rich_html() {
        // rich markdown keeps its structure, links get a safe rel
        assert_eq!(
            sanitize_rich_html("<h2><strong>Settings</strong></h2><ul><li>Strength <code>0.9</code></li></ul><p><a href=\"https://civitai.com/user/a\" rel=\"ugc\">coffee</a></p>"),
            "<h2><strong>Settings</strong></h2><ul><li>Strength <code>0.9</code></li></ul><p><a href=\"https://civitai.com/user/a\" rel=\"noopener noreferrer\">coffee</a></p>"
        );
        // coloured spans: author colours survive, layout props are dropped
        assert_eq!(
            sanitize_rich_html("<p><span style=\"color: rgb(64, 192, 87); font-size: 42px; position: fixed\"><strong>0.9</strong></span></p>"),
            "<p><span style=\"color: rgb(64, 192, 87)\"><strong>0.9</strong></span></p>"
        );
        // colouring may also ride on other tags and on <font color>
        assert_eq!(
            sanitize_rich_html("<h2 style=\"color:yellow;\">Note</h2><p style=\"color:red;\">x</p>"),
            "<h2 style=\"color:yellow\">Note</h2><p style=\"color:red\">x</p>"
        );
        assert_eq!(
            sanitize_rich_html("<font color=\"#ff5722\">orange</font>"),
            "<p><font color=\"#ff5722\">orange</font></p>"
        );
        // scripts, unknown tags and attributes are stripped or escaped
        assert_eq!(sanitize_rich_html("<script>alert(1)</script>Hi"), "<p>Hi</p>");
        assert_eq!(
            sanitize_rich_html("<a href=\"javascript:alert(1)\">x</a>"),
            "<p><a rel=\"noopener noreferrer\">x</a></p>"
        );
        // hand-typed plain text becomes paragraphs, entities stay visible
        assert_eq!(sanitize_rich_html("First line\n\nSecond line"), "<p>First line</p><p>Second line</p>");
        assert_eq!(sanitize_rich_html("Fish &amp; <b>chips</b>"), "<p>Fish &amp; <b>chips</b></p>");
        assert_eq!(sanitize_rich_html("   \n  "), "");
    }

    #[test]
    fn builds_usage_tips() {
        let v: Value = serde_json::json!({ "settings": { "strength": 90, "clipSkip": 2, "garbage": "x" } });
        let tips = usage_tips_of(&v);
        assert_eq!(tips, vec!["Strength: 0.9", "Clip skip: 2", "garbage: x"]);

        let v2: Value = serde_json::json!({ "settings": { "strength": 100 } });
        assert_eq!(usage_tips_of(&v2), vec!["Strength: 1"]);

        // real CivitAI version settings are already generation-scale floats:
        // 1.5 must stay 1.5; min/max bounds are not tips and stay out.
        let real: Value = serde_json::json!({
            "settings": { "strength": 1.5, "maxStrength": 2, "minStrength": 0, "clipSkip": 2 }
        });
        assert_eq!(usage_tips_of(&real), vec!["Strength: 1.5", "Clip skip: 2"]);
        let range_only: Value = serde_json::json!({
            "settings": { "minStrength": 0.8, "maxStrength": 2, "strength": 1.2 }
        });
        assert_eq!(usage_tips_of(&range_only), vec!["Strength: 1.2"]);
        // REST versions have no settings block at all
        assert!(usage_tips_of(&serde_json::json!({ "id": 1 })).is_empty());
    }

    #[test]
    fn pairs_rest_version_with_trpc_version() {
        let detail: Value = serde_json::json!({
            "modelVersions": [
                { "id": 10, "name": "v2", "settings": { "strength": 1.2 }, "trainedWords": ["w2"] },
                { "id": 20, "name": "v1", "settings": { "strength": 0.8 }, "trainedWords": [] }
            ]
        });
        // page order differs, so the id must be the only key
        let rest: Value = serde_json::json!({ "id": 20 });
        let picked = trpc_version(&detail, &rest).unwrap();
        assert_eq!(picked.get("name").and_then(Value::as_str), Some("v1"));
        assert_eq!(
            usage_tips_of(picked),
            vec!["Strength: 0.8"]
        );
        assert!(trained_words_of(picked).is_empty());
        assert_eq!(
            trained_words_of(trpc_version(&detail, &serde_json::json!({ "id": 10 })).unwrap()),
            vec!["w2".to_string()]
        );
        // a version missing from tRPC never borrows another version's data
        let missing: Value = serde_json::json!({ "id": 99 });
        assert!(trpc_version(&detail, &missing).is_none());
    }

    #[test]
    fn picks_primary_tag() {
        let model: Value = serde_json::json!({ "type": "LORA" });
        let tags = vec!["armour".to_string(), "character".to_string()];
        assert_eq!(primary_tag_of(&model, &tags).as_deref(), Some("character"));
        assert_eq!(primary_tag_of(&model, &Vec::new()).as_deref(), Some("lora"));
    }

    #[test]
    fn parses_links() {
        assert_eq!(parse_link("https://civitai.com/images/146266112"), Ok(("images", "146266112".into())));
        assert_eq!(parse_link("https://civitai.red/images/1?postId=3"), Ok(("images", "1".into())));
        assert_eq!(parse_link("civitai.com/images/123/"), Ok(("images", "123".into())));
        assert_eq!(parse_link("https://civitai.com/posts/31782254"), Ok(("posts", "31782254".into())));
        assert_eq!(parse_link("https://example.com/images/5"), Err("CIVITAI_URL".into()));
        assert_eq!(parse_link("https://civitai.com/images/"), Err("CIVITAI_URL".into()));
        assert_eq!(parse_link("牛津"), Err("CIVITAI_URL".into()));
    }

    #[test]
    fn collects_other_resources() {
        // builds a ResolvedVersion with less ceremony
        let rv = |id: i64, kind: &str, name: &str, url: bool| ResolvedVersion {
            id,
            kind: kind.to_string(),
            name: name.to_string(),
            value: "1".to_string(),
            url: url.then(|| format!("https://civitai.com/models/{id}")),
            base_model: String::new(),
        };

        let resolved = vec![
            rv(1, "lora", "SomeLora", true),
            rv(2, "checkpoint", "BigModel", false),
            rv(3, "upscaler", "Remacri", true),
            rv(4, "textualinversion", "Lazy Embeddings", true),
            rv(5, "workflows", "Gladas Workflow", true),
        ];
        let mut loras = vec![Lora { name: "SomeLora".to_string(), value: "0.8".to_string(), url: None, kind: None }];
        push_other_resources(&mut loras, &resolved);
        // checkpoint is skipped (a card field of its own), loras keep no kind,
        // the rest ride along tagged with their CivitAI type
        assert_eq!(loras.len(), 4);
        assert!(loras[0].kind.is_none());
        assert_eq!(loras[1].name, "Remacri");
        assert_eq!(loras[1].kind.as_deref(), Some("upscaler"));
        assert_eq!(loras[2].kind.as_deref(), Some("textualinversion"));
        assert_eq!(loras[3].kind.as_deref(), Some("workflows"));
        assert_eq!(loras[3].url.as_deref(), Some("https://civitai.com/models/5"));

        // dedupe against the names already in the list, case-insensitive
        let more = vec![rv(6, "upscaler", "SOMELORA", false), rv(7, "upscaler", "Remacri", false)];
        push_other_resources(&mut loras, &more);
        assert_eq!(loras.len(), 4);
    }

    #[test]
    fn builds_workflow_summary() {
        let comfy = serde_json::json!({
            "workflow": {
                "nodes": [
                    { "type": "KSamplerAdvanced" },
                    { "type": "VAEDecode" },
                    { "type": "VAEDecode" },
                    { "type": "MarkdownNote" },
                    { "type": "Note" }
                ],
                "links": [[1, 2, 3, 4, 5]],
                "groups": [{ "title": "a" }, { "title": "b" }]
            },
            "prompt": { "1": { "class_type": "KSamplerAdvanced" } }
        });
        let meta = serde_json::json!({ "comfy": comfy.to_string() });
        let wf = workflow_summary_of(&meta, "42", "A neon alley at night").expect("summary");
        assert_eq!(wf.engine, "ComfyUI");
        assert_eq!(wf.node_count, 5);
        assert_eq!(wf.link_count, 1);
        assert_eq!(wf.group_count, 2);
        assert_eq!(wf.node_types[0].name, "VAEDecode");
        assert_eq!(wf.node_types[0].count, 2);
        assert!(wf.node_types.iter().all(|n| !is_note_node(&n.name)));
        assert_eq!(wf.image_id, "42");
        assert_eq!(wf.title, "a-neon-alley-at-night");
    }

    #[test]
    fn summarizes_api_format_workflow() {
        let comfy = serde_json::json!({
            "prompt": {
                "1": { "class_type": "KSampler" },
                "2": { "class_type": "VAEDecode" }
            }
        });
        let meta = serde_json::json!({ "comfy": comfy.to_string() });
        let wf = workflow_summary_of(&meta, "7", "Кириллица").expect("summary");
        assert_eq!(wf.node_count, 2);
        assert_eq!(wf.node_types.len(), 2);
        // no ASCII prompt words → the id keeps the file name safe
        assert_eq!(wf.title, "workflow-7");
        // a page without comfy data has no summary at all
        assert!(workflow_summary_of(&serde_json::json!({}), "7", "x").is_none());
    }

    #[test]
    fn parses_generation_resources() {
        // the page's tRPC list: lora with strength, checkpoint, workflow and
        // two versions of one embedding model (deduped by name)
        let v: Value = serde_json::json!({ "result": { "data": { "json": { "resources": [
            { "modelVersionId": 3079282, "strength": -1.75, "modelId": 2738333, "modelName": "Wetness Slider", "modelType": "LORA", "versionId": 3079282 },
            { "modelVersionId": 3396269, "strength": null, "modelId": 2938537, "modelName": "VXP Krea2", "modelType": "Checkpoint" },
            { "modelVersionId": 3459365, "strength": null, "modelId": 2807513, "modelName": "Gladas' Workflow", "modelType": "Workflows" },
            { "modelVersionId": 1833157, "strength": null, "modelId": 1302719, "modelName": "Lazy Embeddings", "modelType": "TextualInversion" },
            { "modelVersionId": 1860747, "strength": null, "modelId": 1302719, "modelName": "Lazy Embeddings", "modelType": "TextualInversion" }
        ] } } } });
        let got = parse_generation_resources(&v);
        assert_eq!(got.len(), 4);
        assert_eq!(got[0].kind, "lora");
        assert_eq!(got[0].value, "-1.75");
        assert_eq!(got[1].kind, "checkpoint");
        assert_eq!(got[1].value, "1"); // null strength → default
        assert_eq!(got[2].kind, "workflows");
        assert_eq!(got[2].url.as_deref(), Some("https://civitai.com/models/2807513?modelVersionId=3459365"));
        assert_eq!(got[3].kind, "textualinversion");
        assert_eq!(got[3].id, 1833157); // first version wins the name dedupe

        // plain (non-superjson) envelope and malformed entries
        let v2: Value = serde_json::json!({ "result": { "data": { "resources": [
            { "modelVersionId": 5, "modelId": 4, "modelName": "Remacri", "modelType": "Upscaler" },
            { "modelName": "no ids" },
            { "modelVersionId": 6 }
        ] } } });
        let got2 = parse_generation_resources(&v2);
        assert_eq!(got2.len(), 1);
        assert_eq!(got2[0].kind, "upscaler");
        assert_eq!(got2[0].name, "Remacri");

        assert!(parse_generation_resources(&serde_json::json!({})).is_empty());
    }

    /// Live regression: embeddings and workflows never ride in the REST meta —
    /// the page's getGenerationData list must bring them in.
    #[test]
    #[ignore = "needs network"]
    fn live_import_embedding_and_workflow() {
        let dir = std::env::temp_dir().join(format!("promptshelf-civitai-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = crate::store::open(&dir).unwrap();
        init_schema(&conn).unwrap();

        let res = run(&dir, "https://civitai.com/images/148412565").expect("import should succeed");
        let wf = res.loras.iter().find(|l| l.kind.as_deref() == Some("workflows"));
        let kinds: Vec<(&str, Option<&str>)> = res.loras.iter().map(|l| (l.name.as_str(), l.kind.as_deref())).collect();
        assert!(wf.is_some(), "workflow must be imported: {kinds:?}");
        assert!(wf.unwrap().url.is_some());
        if let Some(img) = &res.image {
            let _ = std::fs::remove_file(&img.temp_path);
        }

        let res2 = run(&dir, "https://civitai.com/images/117575954").expect("import should succeed");
        let emb = res2.loras.iter().find(|l| l.kind.as_deref() == Some("textualinversion"));
        let kinds2: Vec<(&str, Option<&str>)> = res2.loras.iter().map(|l| (l.name.as_str(), l.kind.as_deref())).collect();
        assert!(emb.is_some(), "embedding must be imported: {kinds2:?}");
        assert!(emb.unwrap().url.is_some());
        if let Some(img) = &res2.image {
            let _ = std::fs::remove_file(&img.temp_path);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_lora_tags() {
        let p = "start <lora:Krea2_GrippyPussy_v1:1.0> mid <lora:Famegrid-Natural-V1-Krea-2:1> <lora:VectorKreaRaw_v1:0.85> end @wat";
        let ls = parse_lora_tags(p);
        assert_eq!(ls.len(), 3);
        assert_eq!(ls[0].name, "Krea2_GrippyPussy_v1");
        assert_eq!(ls[0].value, "1");
        assert_eq!(ls[2].value, "0.85");

        // name:folder:weight triple form
        let ls2 = parse_lora_tags("<lora:add_detail:models/lora:0.8>");
        assert_eq!(ls2.len(), 1);
        assert_eq!(ls2[0].name, "add_detail");
        assert_eq!(ls2[0].value, "0.8");

        // dedupe by name
        let ls3 = parse_lora_tags("<lora:a:1> <lora:A:2>");
        assert_eq!(ls3.len(), 1);
    }

    #[test]
    fn builds_other_meta() {
        let meta: Value = serde_json::json!({
            "seed": 557832969775936u64,
            "Model": "lustifyNSFWCheckpoint_v10Krea2",
            "steps": 9,
            "width": 896,
            "height": 1088,
            "sampler": "Euler",
            "cfgScale": 1,
            "prompt": "long text",
            "Version": "ComfyUI",
            "Custom Thing": "hello"
        });
        let rows = other_meta(&meta, &serde_json::json!({}));
        let ks: Vec<&str> = rows.iter().map(|r| r.k.as_str()).collect();
        assert_eq!(ks, vec!["Seed", "Steps", "Sampler", "CFG", "Size", "Version", "Custom Thing"]);
        assert_eq!(rows[0].v, "557832969775936");
        assert_eq!(rows[4].v, "896 × 1088");
        assert!(!ks.contains(&"prompt"));
    }

    #[test]
    fn parses_resource_urns() {
        assert_eq!(
            parse_resource_urn("urn:air:sdxl:lora:civitai:120723@145907"),
            Some(("lora", 120723, 145907))
        );
        assert_eq!(
            parse_resource_urn("urn:air:sdxl:lycoris:civitai:846953@1219983"),
            Some(("lycoris", 846953, 1219983))
        );
        assert_eq!(
            parse_resource_urn("urn:air:sdxl:checkpoint:civitai:140272@1697082"),
            Some(("checkpoint", 140272, 1697082))
        );
        assert_eq!(parse_resource_urn("DetailedEyes_XL"), None);
        assert_eq!(parse_resource_urn("urn:air:sdxl:lora:other:1@2"), None);
    }

    #[test]
    fn collects_version_candidates() {
        // current CivitAI shape: untyped entries plus a typed tail; typed
        // loras resolve first, untyped next, checkpoints/upscalers last
        let meta: Value = serde_json::json!({
            "civitaiResources": [
                { "weight": 1, "modelVersionId": 100 },
                { "weight": 1, "modelVersionId": 100 },
                { "weight": 0.9, "modelVersionId": 101 },
                { "type": "checkpoint", "modelVersionId": 102 },
                { "type": "upscaler", "modelVersionId": 103 },
                { "type": "lora", "weight": 1, "modelVersionId": 104 },
                { "type": "lycoris", "weight": 0.5, "modelVersionId": 105 }
            ],
            "additionalResources": [
                { "name": "urn:air:sdxl:lora:civitai:987736@1209350", "type": "lora", "strength": 0.3 }
            ]
        });
        let got = version_candidates(&meta);
        let ids: Vec<i64> = got.iter().map(|(id, _)| *id).collect();
        assert_eq!(ids, vec![104, 105, 1209350, 100, 101, 102, 103]);
        let weights: Vec<Option<String>> = got.iter().map(|(_, w)| w.clone()).collect();
        assert_eq!(weights[0].as_deref(), Some("1"));
        assert_eq!(weights[1].as_deref(), Some("0.5"));
        assert_eq!(weights[2].as_deref(), Some("0.3"));
        assert_eq!(weights[3].as_deref(), Some("1"));
        assert_eq!(weights[5].as_deref(), None); // checkpoint carries no weight
    }

    /// Live regression: on-site generations whose civitaiResources carry no
    /// `type` (resolved from the API response instead) and a URN "Model".
    #[test]
    #[ignore = "needs network"]
    fn live_import_onsite_resources() {
        let dir = std::env::temp_dir().join(format!("promptshelf-civitai-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = crate::store::open(&dir).unwrap();
        init_schema(&conn).unwrap();
        let res = run(&dir, "https://civitai.red/images/82180349").expect("import should succeed");
        println!("checkpoint: {:?}", res.checkpoint);
        for l in &res.loras {
            println!("lora: name={:?} value={:?} kind={:?} url={:?}", l.name, l.value, l.kind, l.url);
        }
        if let Some(img) = &res.image {
            let _ = std::fs::remove_file(&img.temp_path);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Full live pipeline: real network. Run manually: cargo test -- --ignored
    #[test]
    #[ignore = "needs network"]
    fn live_import_end_to_end() {
        let dir = std::env::temp_dir().join(format!("promptshelf-civitai-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = crate::store::open(&dir).unwrap();
        init_schema(&conn).unwrap();

        let res = run(&dir, "https://civitai.com/images/146266112").expect("import should succeed");
        assert!(!res.prompt.is_empty(), "prompt must be filled");
        let img = res.image.as_ref().expect("photo must be staged");
        assert!(std::path::Path::new(&img.temp_path).exists(), "temp file must exist");
        assert!(img.width > 0 && img.height > 0);
        assert_eq!(res.author, "_GamerOne");
        assert!(!res.checkpoint.is_empty(), "checkpoint from meta.Model");
        assert!(!res.loras.is_empty(), "lora tags parsed from prompt");
        assert!(!res.tags.is_empty(), "tags fetched from the post");
        assert_eq!(res.tags[0], "nswf"); // yes, CivitAI's own tag has the typo
        // Community-voted/automated tags come from tag.getVotableTags (tRPC):
        // "nude" is an automated moderation tag that the post never carries.
        assert!(
            res.tags.iter().any(|t| t == "nude"),
            "votable tags must be merged: {:?}",
            res.tags
        );
        let seed = res.meta.iter().find(|m| m.k == "Seed").map(|m| m.v.clone());
        assert_eq!(seed.as_deref(), Some("557832969775936"));

        // Negative prompt: CivitAI stores it camelCase ("negativePrompt"); this
        // second image is a case where the negative is present in the meta.
        let res2 = run(&dir, "https://civitai.com/images/9173928").expect("import should succeed");
        assert!(
            !res2.negative_prompt.is_empty(),
            "negativePrompt must be picked up: {:?}",
            res2.negative_prompt
        );
        if let Some(img) = &res2.image {
            let _ = std::fs::remove_file(&img.temp_path);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live regression: `?modelVersionId=` must pin the imported version, not
    /// silently fall back to the model page's default (first) version.
    #[test]
    #[ignore = "needs network"]
    fn live_model_import_pins_requested_version() {
        let dir = std::env::temp_dir().join(format!("promptshelf-civitai-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = crate::store::open(&dir).unwrap();
        init_schema(&conn).unwrap();

        let res = run_model(
            &dir,
            "https://civitai.red/models/2151066/hela-deaths-elegant-daughter?modelVersionId=3129534",
        )
        .expect("import should succeed");
        assert_eq!(res.base_model, "Krea 2", "pinned version must win");
        assert_eq!(
            res.source_key.as_deref(),
            Some("civitai:model:2151066:3129534"),
            "origin key must pin the version"
        );
        for img in &res.images {
            let _ = std::fs::remove_file(&img.temp_path);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live regression: the public REST model response has no version
    /// settings — usage tips must come from the site's tRPC payload.
    #[test]
    #[ignore = "needs network"]
    fn live_model_import_reads_usage_tips() {
        let dir = std::env::temp_dir().join(format!("promptshelf-civitai-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = crate::store::open(&dir).unwrap();
        init_schema(&conn).unwrap();

        let res = run_model(
            &dir,
            "https://civitai.com/models/2751876/ipod-touch-4th-generation-camera-style?modelVersionId=3282797",
        )
        .expect("import should succeed");
        assert_eq!(res.base_model, "Krea 2");
        assert_eq!(res.usage_tips, vec!["Strength: 1.5"]);
        for img in &res.images {
            let _ = std::fs::remove_file(&img.temp_path);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn base_model_backfill_uses_import_meta_and_ignores_checkpoints() {
        let dir = std::env::temp_dir().join(format!("promptshelf-backfill-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = crate::store::open(&dir).unwrap();
        init_schema(&conn).unwrap();
        conn.execute_batch(
            r#"INSERT INTO cards (id, prompt, created_at, updated_at, checkpoint, base_model, meta_json, source_key) VALUES
                ('a', 'p', '2026-11-10', '2026-11-10', 'krea2_turbo_fp8', '', '[{"k":"baseModel","v":"Krea 2"}]', 'civitai:images:1'),
                ('b', 'p', '2026-11-10', '2026-11-10', 'Krea2_Something', '', '[]', NULL),
                ('c', 'p', '2026-11-10', '2026-11-10', 'krea2_v1', '', '[{"k":"Base model","v":"Krea 2 Turbo"}]', 'civitai:images:2'),
                ('d', 'p', '2026-11-10', '2026-11-10', 'KREA2\\file_v15', '', '[]', NULL);"#,
        )
        .unwrap();

        let updated = backfill_card_base_models_inner(&dir).unwrap();
        assert_eq!(updated, 2);
        let read = |id: &str| -> String {
            conn.query_row("SELECT base_model FROM cards WHERE id = ?1", [id], |r| r.get(0)).unwrap()
        };
        assert_eq!(read("a"), "Krea 2");
        assert_eq!(read("c"), "Krea 2 Turbo");
        // No origin to ask and no stored family: the checkpoint name is not a model.
        assert_eq!(read("b"), "");
        assert_eq!(read("d"), "");
        let options = crate::cards::list_card_models_inner(&dir).unwrap();
        assert_eq!(options.len(), 2);
        assert!(options.iter().all(|m| !m.name.contains("Krea2_") && !m.name.contains("KREA2")));
        // A completed pass is retired; later calls are cheap no-ops.
        assert_eq!(backfill_card_base_models_inner(&dir).unwrap(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_by_hash_responses_for_loras_and_checkpoints() {
        let lora = serde_json::json!({
            "id": 3067659,
            "name": "v1.0",
            "modelId": 2533032,
            "baseModel": "Krea 2",
            "trainedWords": ["krea style", "painterly"],
            "model": { "id": 2533032, "name": "Age Krea2", "type": "LORA" },
            "images": [
                { "url": "https://img/a.mp4", "type": "video" },
                { "url": "https://img/a.jpeg", "type": "image" }
            ]
        });
        assert_eq!(
            parse_hash_lookup(&lora).unwrap(),
            HashLookup::Found(HashLookupFound {
                model_id: 2533032,
                version_id: 3067659,
                model_name: "Age Krea2".into(),
                version_name: "v1.0".into(),
                model_type: "LORA".into(),
                base_model: "Krea 2".into(),
                trained_words: vec!["krea style".into(), "painterly".into()],
                image_count: 2,
                preview_url: Some("https://img/a.jpeg".into()),
            })
        );

        let checkpoint = serde_json::json!({
            "id": 42,
            "name": "Checkpoint v2",
            "model": { "id": 7, "name": "Big Model", "type": "Checkpoint" },
            "baseModel": "SDXL 1.0",
            "trainedWords": []
        });
        match parse_hash_lookup(&checkpoint).unwrap() {
            HashLookup::Found(f) => {
                assert_eq!(f.model_id, 7);
                assert_eq!(f.version_id, 42);
                assert_eq!(f.model_type, "Checkpoint");
                assert!(f.trained_words.is_empty());
                assert_eq!(f.image_count, 0);
                assert_eq!(f.preview_url, None);
            }
            other => panic!("expected found, got {other:?}"),
        }
        assert!(parse_hash_lookup(&serde_json::json!({ "error": "Model not found" })).is_err());
    }

    #[test]
    #[ignore = "live CivitAI lookup"]
    fn looks_up_real_file_by_hash() {
        let dir = std::env::temp_dir().join(format!("promptshelf-hash-live-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let found = lookup_model_version_by_hash(
            &dir,
            "43fb1a7dc734f99df01add68c15a1bddb9bfdbca0a8773afa9b4968c03f60a9c",
        )
        .unwrap();
        match found {
            HashLookup::Found(f) => {
                assert_eq!(f.model_id, 2533032);
                assert_eq!(f.version_id, 3067659);
            }
            other => panic!("expected found, got {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

