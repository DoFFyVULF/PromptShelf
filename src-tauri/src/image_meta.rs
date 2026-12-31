//! Generation metadata embedded in image files (PNG / WebP / JPEG).
//!
//! Local generators write their settings into the file itself:
//! - ComfyUI: PNG `tEXt`/`iTXt`/`zTXt` chunks `prompt` (API graph) and
//!   `workflow` (UI graph);
//! - A1111 / Forge / reForge: an EXIF `UserComment` (or PNG `parameters`
//!   chunk) holding `positive\nNegative prompt: …\nSteps: …`;
//! - WebP: EXIF (`VP8X` → `EXIF` chunk) and XMP, read through the same EXIF
//!   reader.
//!
//! The module only reads metadata and returns an `ImageMetadata` for the
//! editor's “recognized” preview; it never touches the library.

use crate::civitai::parse_lora_tags;
use crate::models::{ImageMetadata, Lora, MetaItem, PromptCardFile};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;

const MAX_LORAS: usize = 24;
const MAX_META_ROWS: usize = 24;
const MAX_BLOB_BYTES: usize = 16 * 1024 * 1024;

// ---------------------------------------------------------------- entry points

/// Read generation metadata from an image file. Returns `None` when the file
/// has no recognizable prompt/parameters (plain screenshots, photos, …).
pub fn read_metadata_file(path: &Path) -> Option<ImageMetadata> {
    let bytes = std::fs::read(path).ok()?;
    parse_image_metadata(&bytes)
}

/// Same as `read_metadata_file` for bytes already in memory.
pub fn parse_image_metadata(bytes: &[u8]) -> Option<ImageMetadata> {
    let raw = extract_raw(bytes);
    // A PromptShelf-exported PNG restores losslessly from its private payload;
    // read it before any generic generator-metadata parsing.
    if let Some(m) = prompt_card_metadata(&raw.text) {
        return Some(m);
    }
    let mut extra: Vec<String> = Vec::new();
    let mut cursor = std::io::Cursor::new(bytes);
    if let Ok(exif) = exif::Reader::new().read_from_container(&mut cursor) {
        for tag in [exif::Tag::UserComment, exif::Tag::ImageDescription] {
            if let Some(field) = exif.get_field(tag, exif::In::PRIMARY) {
                if let Some(text) = exif_field_text(field) {
                    extra.push(text);
                }
            }
        }
    }
    extra.extend(raw.comments.iter().cloned());
    if let Some(xmp) = raw.xmp {
        extra.push(xmp);
    }
    metadata_from_parts(&raw.text, &extra)
}

/// Tauri command: metadata of an arbitrary image path (staged temp file or a
/// user-picked file via the editor's “Choose files”).
#[tauri::command]
pub fn read_image_metadata(path: String) -> Result<Option<ImageMetadata>, String> {
    Ok(read_metadata_file(Path::new(&path)))
}

// ---------------------------------------------------------------- raw containers

#[derive(Default)]
pub(crate) struct RawMeta {
    /// Lowercased chunk keyword → text (PNG tEXt/iTXt/zTXt, WebP tEXt).
    pub(crate) text: HashMap<String, String>,
    comments: Vec<String>,
    xmp: Option<String>,
}

pub(crate) fn extract_raw(bytes: &[u8]) -> RawMeta {
    let mut raw = RawMeta::default();
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        parse_png(bytes, &mut raw);
    } else if bytes.starts_with(&[0xFF, 0xD8]) {
        parse_jpeg(bytes, &mut raw);
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        parse_webp(bytes, &mut raw);
    }
    raw
}

fn inflate(data: &[u8]) -> Option<String> {
    let mut out = String::new();
    let decoder = flate2::read::ZlibDecoder::new(data);
    decoder
        .take(MAX_BLOB_BYTES as u64)
        .read_to_string(&mut out)
        .ok()?;
    Some(out)
}

fn key_lower(raw: &[u8]) -> String {
    String::from_utf8_lossy(raw).trim().to_ascii_lowercase()
}

fn parse_png(bytes: &[u8], raw: &mut RawMeta) {
    let mut i = 8usize;
    while i + 12 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]) as usize;
        let kind = &bytes[i + 4..i + 8];
        let start = i + 8;
        let Some(end) = start.checked_add(len) else {
            break;
        };
        if end + 4 > bytes.len() {
            break;
        }
        let data = &bytes[start..end];
        if len <= MAX_BLOB_BYTES {
            match kind {
                b"tEXt" => {
                    if let Some(pos) = data.iter().position(|b| *b == 0) {
                        raw.text.insert(
                            key_lower(&data[..pos]),
                            String::from_utf8_lossy(&data[pos + 1..]).into_owned(),
                        );
                    }
                }
                b"zTXt" => {
                    if let Some(pos) = data.iter().position(|b| *b == 0) {
                        if pos + 2 <= data.len() {
                            if let Some(text) = inflate(&data[pos + 2..]) {
                                raw.text.insert(key_lower(&data[..pos]), text);
                            }
                        }
                    }
                }
                b"iTXt" => {
                    if let Some(pos) = data.iter().position(|b| *b == 0) {
                        // keyword \0 comp_flag comp_method lang \0 translated \0 text
                        let rest = &data[pos + 1..];
                        if rest.len() >= 2 {
                            let compressed = rest[0] == 1;
                            let after = &rest[2..];
                            let Some(lang_end) = after.iter().position(|b| *b == 0) else {
                                continue;
                            };
                            let after_lang = &after[lang_end + 1..];
                            let Some(trans_end) = after_lang.iter().position(|b| *b == 0) else {
                                continue;
                            };
                            let body = &after_lang[trans_end + 1..];
                            let text = if compressed {
                                inflate(body)
                            } else {
                                Some(String::from_utf8_lossy(body).into_owned())
                            };
                            if let Some(text) = text {
                                raw.text.insert(key_lower(&data[..pos]), text);
                            }
                        }
                    }
                }
                // Text chunks may legitimately follow the pixel data; keep
                // scanning until IEND instead of stopping at the first IDAT.
                b"IEND" => break,
                _ => {}
            }
        }
        i = end + 4;
    }
}

fn prompt_card_metadata(texts: &HashMap<String, String>) -> Option<ImageMetadata> {
    let raw = texts.get("promptshelf")?.trim_matches('\0').trim();
    let payload: PromptCardFile = serde_json::from_str(raw).ok()?;
    // The ComfyUI graph travels in `workflow` (UI graph) or `prompt` (API
    // graph); keep whichever JSON object is present for restoring the file.
    let workflow_graph = ["workflow", "prompt"]
        .iter()
        .find_map(|key| {
            let value = texts.get(*key)?.trim_matches('\0').trim();
            serde_json::from_str::<Value>(value)
                .ok()
                .filter(Value::is_object)
                .map(|_| value.to_string())
        });
    Some(ImageMetadata {
        engine: "PromptShelf".to_string(),
        prompt: payload.prompt.clone(),
        negative_prompt: payload.negative_prompt.clone(),
        checkpoint: payload.checkpoint.clone().unwrap_or_default(),
        base_model: payload.base_model.clone(),
        loras: payload.loras.clone(),
        meta: payload.meta.clone(),
        promptshelf: Some(payload),
        workflow_graph,
    })
}

/// Extract the embedded ComfyUI graph JSON from an image file, if any.
/// Used when a restored card with a workflow summary is saved: the dropped
/// PNG carries the graph, so the library can write its `Workflows/*.json`.
pub(crate) fn read_workflow_graph_file(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let raw = extract_raw(&bytes);
    ["workflow", "prompt"].iter().find_map(|key| {
        let value = raw.text.get(*key)?.trim_matches('\0').trim();
        serde_json::from_str::<Value>(value)
            .ok()
            .filter(Value::is_object)
            .map(|_| value.to_string())
    })
}

fn parse_jpeg(bytes: &[u8], raw: &mut RawMeta) {
    const XMP_PREFIX: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
    let mut i = 2usize;
    while i + 1 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) || marker == 0x00 {
            continue;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if len < 2 {
            break;
        }
        let start = i + 2;
        let Some(end) = start.checked_add(len - 2) else {
            break;
        };
        if end > bytes.len() {
            break;
        }
        let data = &bytes[start..end];
        i = end;
        if data.len() > MAX_BLOB_BYTES {
            continue;
        }
        match marker {
            0xFE => {
                let text = String::from_utf8_lossy(data)
                    .trim_matches('\0')
                    .trim()
                    .to_string();
                if !text.is_empty() {
                    raw.comments.push(text);
                }
            }
            0xE1 => {
                if data.starts_with(XMP_PREFIX) {
                    raw.xmp = Some(String::from_utf8_lossy(&data[XMP_PREFIX.len()..]).into_owned());
                }
            }
            _ => {}
        }
    }
}

fn parse_webp(bytes: &[u8], raw: &mut RawMeta) {
    let mut i = 12usize;
    while i + 8 <= bytes.len() {
        let fourcc = &bytes[i..i + 4];
        let size =
            u32::from_le_bytes([bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]]) as usize;
        let start = i + 8;
        let Some(end) = start.checked_add(size) else {
            break;
        };
        if end > bytes.len() {
            break;
        }
        let data = &bytes[start..end];
        if size <= MAX_BLOB_BYTES {
            if fourcc == b"XMP " {
                raw.xmp = Some(String::from_utf8_lossy(data).into_owned());
            } else if fourcc == b"tEXt" {
                if let Some(pos) = data.iter().position(|b| *b == 0) {
                    raw.text.insert(
                        key_lower(&data[..pos]),
                        String::from_utf8_lossy(&data[pos + 1..]).into_owned(),
                    );
                }
            }
        }
        i = end + (size & 1);
    }
}

// ---------------------------------------------------------------- EXIF text

fn exif_field_text(field: &exif::Field) -> Option<String> {
    let text = match &field.value {
        exif::Value::Ascii(parts) => parts
            .iter()
            .map(|p| String::from_utf8_lossy(p).into_owned())
            .collect::<Vec<_>>()
            .join(""),
        exif::Value::Undefined(bytes, _) | exif::Value::Byte(bytes) => decode_exif_bytes(bytes),
        _ => field
            .display_value()
            .to_string()
            .trim_matches('"')
            .to_string(),
    };
    let text = text.trim_matches('\0').trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn decode_utf16(bytes: &[u8], little_endian_hint: Option<bool>) -> Option<String> {
    if bytes.len() < 2 {
        return None;
    }
    let le = match little_endian_hint {
        Some(v) => v,
        None => {
            if bytes.starts_with(&[0xFF, 0xFE]) {
                true
            } else if bytes.starts_with(&[0xFE, 0xFF]) {
                false
            } else {
                // UTF-16LE ASCII text has zero high bytes, BE has them first
                let odd_zeros = bytes.iter().skip(1).step_by(2).filter(|b| **b == 0).count();
                let even_zeros = bytes.iter().step_by(2).filter(|b| **b == 0).count();
                odd_zeros >= even_zeros
            }
        }
    };
    let start = if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        2
    } else {
        0
    };
    let units: Vec<u16> = bytes[start..]
        .chunks_exact(2)
        .map(|c| {
            if le {
                u16::from_le_bytes([c[0], c[1]])
            } else {
                u16::from_be_bytes([c[0], c[1]])
            }
        })
        .collect();
    let s = String::from_utf16_lossy(&units);
    let s = s.trim_matches('\0').trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// EXIF UserComment: 8-byte charset prefix (`ASCII\0\0\0`, `UNICODE\0`, …)
/// followed by the text in that charset. Many writers put plain UTF-8 there.
fn decode_exif_bytes(bytes: &[u8]) -> String {
    let bytes = bytes.strip_suffix(&[0]).unwrap_or(bytes);
    if bytes.len() >= 8 {
        let prefix = &bytes[..8];
        if prefix == b"ASCII\0\0\0" || prefix == b"JIS\0\0\0\0\0" || prefix == b"\0\0\0\0\0\0\0\0" {
            return String::from_utf8_lossy(&bytes[8..])
                .trim_matches('\0')
                .to_string();
        }
        if prefix == b"UNICODE\0" {
            if let Some(s) = decode_utf16(&bytes[8..], None) {
                return s;
            }
        }
    }
    // UTF-16LE tags (e.g. Windows XPComment written as raw bytes)
    if bytes.len() >= 4 && bytes.len() % 2 == 0 {
        let odd_zeros = bytes.iter().skip(1).step_by(2).filter(|b| **b == 0).count();
        if odd_zeros * 2 >= bytes.len() / 2 {
            if let Some(s) = decode_utf16(bytes, Some(true)) {
                return s;
            }
        }
    }
    String::from_utf8_lossy(bytes)
        .trim_matches('\0')
        .to_string()
}

// ---------------------------------------------------------------- dispatch

fn metadata_from_parts(texts: &HashMap<String, String>, extra: &[String]) -> Option<ImageMetadata> {
    let workflow = texts.get("workflow").map(String::as_str);
    if let Some(prompt_raw) = texts.get("prompt") {
        if let Some(m) = parse_parameters_blob(prompt_raw, workflow, false) {
            return Some(m);
        }
    }
    if let Some(params) = texts.get("parameters") {
        if let Some(m) = parse_parameters_blob(params, None, false) {
            return Some(m);
        }
    }
    if let Some(wf) = workflow {
        if let Some(m) = parse_comfy_workflow_str(wf) {
            return Some(m);
        }
    }
    for blob in extra {
        let blob = blob.trim_matches('\0').trim();
        if blob.is_empty() {
            continue;
        }
        if let Some(m) = parse_parameters_blob(blob, None, true) {
            return Some(m);
        }
    }
    // Other text chunks (NovelAI `Description`/`Comment`, InvokeAI
    // `sd-metadata`, generic comments) may carry JSON or parameters too.
    let mut rest: Vec<(&String, &String)> = texts
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "prompt" | "parameters" | "workflow" | "promptshelf"))
        .collect();
    rest.sort_by_key(|(k, _)| k.as_str());
    for (_, blob) in rest {
        let blob = blob.trim_matches('\0').trim();
        if blob.is_empty() {
            continue;
        }
        if let Some(m) = parse_parameters_blob(blob, None, true) {
            return Some(m);
        }
    }
    None
}

/// Parse a blob that may be JSON (ComfyUI graph, A1111/Forge JSON) or A1111
/// `parameters` text. `strict` is used for EXIF/comment blobs so a random
/// camera comment is not mistaken for generation settings.
fn parse_parameters_blob(
    blob: &str,
    workflow_hint: Option<&str>,
    strict: bool,
) -> Option<ImageMetadata> {
    let trimmed = blob.trim_matches('\0').trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('{') {
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            if let Some(m) = parse_json_blob(&value, workflow_hint) {
                return Some(m);
            }
        }
    }
    parse_a1111(trimmed, strict)
}

fn parse_json_blob(value: &Value, workflow_hint: Option<&str>) -> Option<ImageMetadata> {
    match value {
        Value::String(s) => parse_parameters_blob(s, workflow_hint, false),
        Value::Object(obj) => {
            if is_api_graph(obj) {
                return parse_comfy_api(obj, workflow_hint);
            }
            if obj.get("nodes").and_then(Value::as_array).is_some() {
                return parse_comfy_workflow_value(value);
            }
            parse_json_fields(obj)
        }
        _ => None,
    }
}

// ---------------------------------------------------------------- A1111 / Forge

/// Split the A1111 settings line on `, ` only where a new `Key:` starts, so
/// commas inside values (prompts in ADetailer, lora hashes, …) stay intact.
fn split_settings_line(line: &str) -> Vec<(String, String)> {
    let bytes = line.as_bytes();
    let mut starts = vec![0usize];
    let mut in_quotes = false;
    let mut escaped = false;
    for i in 0..bytes.len().saturating_sub(1) {
        let b = bytes[i];
        if escaped {
            escaped = false;
            continue;
        }
        if b == b'\\' && in_quotes {
            escaped = true;
            continue;
        }
        if b == b'"' {
            in_quotes = !in_quotes;
            continue;
        }
        if !in_quotes && b == b',' && bytes[i + 1] == b' ' {
            let rest = &line[i + 2..];
            if looks_like_key_start(rest) {
                starts.push(i + 2);
            }
        }
    }
    let mut out = Vec::new();
    for (n, start) in starts.iter().enumerate() {
        let end = starts
            .get(n + 1)
            .map(|s| s.saturating_sub(2))
            .unwrap_or(line.len());
        if *start >= end {
            continue;
        }
        let part = line[*start..end].trim();
        if let Some((k, v)) = part.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().trim_matches('"').trim().to_string();
            if !key.is_empty() && !val.is_empty() {
                out.push((key, val));
            }
        }
    }
    out
}

fn looks_like_key_start(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() => {}
        _ => return false,
    }
    let mut len = 0usize;
    for c in s.chars() {
        if c == ':' {
            return len > 0;
        }
        if len >= 48 {
            return false;
        }
        if !(c.is_ascii_alphanumeric()
            || matches!(c, ' ' | '_' | '-' | '/' | '.' | '+' | '(' | ')' | '#' | '%'))
        {
            return false;
        }
        len += c.len_utf8();
    }
    false
}

fn parse_a1111(blob: &str, strict: bool) -> Option<ImageMetadata> {
    let norm = blob.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = norm.lines().collect();
    let settings_idx = lines
        .iter()
        .rposition(|l| l.trim_start().to_ascii_lowercase().starts_with("steps:"));
    let has_negative = lines.iter().any(|l| {
        l.trim_start()
            .to_ascii_lowercase()
            .starts_with("negative prompt:")
    });
    if strict && settings_idx.is_none() && !has_negative {
        return None;
    }
    if strict && settings_idx.is_none() {
        return None;
    }

    let (body_lines, settings_line): (&[&str], &str) = match settings_idx {
        Some(i) => (&lines[..i], lines[i].trim()),
        None => (&lines[..], ""),
    };

    let neg_pos = body_lines.iter().position(|l| {
        l.trim_start()
            .to_ascii_lowercase()
            .starts_with("negative prompt:")
    });
    let (positive, negative) = match neg_pos {
        Some(i) => {
            let positive = body_lines[..i].join("\n").trim().to_string();
            let first = body_lines[i].trim_start();
            let after_colon = first.split_once(':').map(|(_, v)| v).unwrap_or("");
            let mut neg_lines = vec![after_colon.trim_start().to_string()];
            neg_lines.extend(body_lines[i + 1..].iter().map(|s| s.to_string()));
            let negative = neg_lines.join("\n").trim().to_string();
            (positive, negative)
        }
        None => (body_lines.join("\n").trim().to_string(), String::new()),
    };

    let mut settings: HashMap<String, String> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    if !settings_line.is_empty() {
        for (k, v) in split_settings_line(settings_line) {
            if !settings.contains_key(&k) {
                order.push(k.clone());
            }
            settings.insert(k, v);
        }
    }

    let mut take = |keys: &[&str]| -> Option<String> {
        for k in keys {
            if let Some(v) = settings.remove(*k) {
                if !v.trim().is_empty() {
                    return Some(v.trim().to_string());
                }
            }
        }
        None
    };

    let seed = take(&["seed"]);
    let steps = take(&["steps"]);
    let sampler = take(&["sampler"]);
    let scheduler = take(&["schedule type", "scheduler"]);
    let cfg = take(&["cfg scale", "cfg", "guidance"]);
    let size = take(&["size"]);
    let model_hash = take(&["model hash"]);
    let vae = take(&["vae"]);
    let clip_skip = take(&["clip skip"]);
    let denoise = take(&["denoising strength"]);
    let version = take(&["version"]);
    let base_model_setting = take(&["base model", "basemodel", "base_model"]);
    let checkpoint_raw = take(&["model"]);
    let checkpoint = checkpoint_raw
        .as_deref()
        .map(asset_name)
        .unwrap_or_default();

    // "Lora hashes" is bookkeeping, not a generation knob the card displays.
    settings.remove("lora hashes");

    let mut meta: Vec<MetaItem> = Vec::new();
    let mut push = |k: &str, v: Option<String>| {
        if let Some(v) = v {
            let v = v.trim().to_string();
            if !v.is_empty() && meta.len() < MAX_META_ROWS {
                meta.push(MetaItem {
                    k: k.to_string(),
                    v,
                });
            }
        }
    };
    push("Seed", seed);
    push("Steps", steps);
    push("Sampler", sampler);
    push("Scheduler", scheduler);
    push("CFG", cfg);
    push("Size", size);
    push("Model hash", model_hash);
    push("VAE", vae);
    push("Clip skip", clip_skip);
    push("Denoise", denoise);
    push("Version", version);
    for k in order {
        if meta.len() >= MAX_META_ROWS {
            break;
        }
        if let Some(v) = settings.get(&k) {
            let label = prettify_key(&k);
            if label.len() <= 48 && v.len() <= 400 {
                meta.push(MetaItem {
                    k: label,
                    v: v.clone(),
                });
            }
        }
    }

    let mut loras = parse_lora_tags(&positive);
    if loras.len() > MAX_LORAS {
        loras.truncate(MAX_LORAS);
    }

    let base_model = base_model_setting.unwrap_or_else(|| {
        let mut hints: Vec<String> = Vec::new();
        if !checkpoint.is_empty() {
            hints.push(checkpoint.clone());
        }
        hints.extend(loras.iter().map(|l| l.name.clone()));
        if let Some(v) = settings.get("vae") {
            hints.push(v.clone());
        }
        infer_base_model(&hints)
    });

    let has_any = !positive.is_empty()
        || !negative.is_empty()
        || !checkpoint.is_empty()
        || !loras.is_empty()
        || !meta.is_empty();
    if !has_any {
        return None;
    }

    Some(ImageMetadata {
        engine: "A1111".to_string(),
        prompt: positive,
        negative_prompt: negative,
        checkpoint,
        base_model,
        loras,
        meta,
        promptshelf: None,
        workflow_graph: None,
    })
}

fn prettify_key(lower: &str) -> String {
    let mut out = String::new();
    for (i, word) in lower.split(' ').filter(|w| !w.is_empty()).enumerate() {
        if i > 0 {
            out.push(' ');
        }
        let mut chars = word.chars();
        if let Some(first) = chars.next() {
            out.extend(first.to_uppercase());
            out.push_str(chars.as_str());
        }
    }
    out
}

/// A1111/ComfyUI prompt lora tags and JSON imports share the same Lora shape.
fn parse_json_fields(obj: &serde_json::Map<String, Value>) -> Option<ImageMetadata> {
    let text_of = |keys: &[&str]| -> Option<String> {
        keys.iter().find_map(|k| {
            let v = obj.get(*k)?;
            match v {
                Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            }
        })
    };
    let prompt =
        text_of(&["prompt", "positive", "positive_prompt", "positivePrompt"]).unwrap_or_default();
    let negative = text_of(&[
        "negative_prompt",
        "negativePrompt",
        "negative",
        "Negative prompt",
        "uc",
    ])
    .unwrap_or_default();
    let checkpoint_raw = text_of(&["checkpoint", "model", "model_name", "Model"]);
    let checkpoint = checkpoint_raw
        .as_deref()
        .map(asset_name)
        .unwrap_or_default();
    let base_model_setting =
        text_of(&["base_model", "baseModel", "Base model"]).unwrap_or_default();

    let mut meta: Vec<MetaItem> = Vec::new();
    let mut push = |k: &str, v: Option<String>| {
        if let Some(v) = v {
            let v = v.trim().to_string();
            if !v.is_empty() && meta.len() < MAX_META_ROWS {
                meta.push(MetaItem {
                    k: k.to_string(),
                    v,
                });
            }
        }
    };
    push("Seed", text_of(&["seed", "Seed"]));
    push("Steps", text_of(&["steps", "Steps"]));
    push("Sampler", text_of(&["sampler", "Sampler", "sampler_name"]));
    push(
        "Scheduler",
        text_of(&["scheduler", "Scheduler", "schedule_type"]),
    );
    push(
        "CFG",
        text_of(&[
            "cfg",
            "cfg_scale",
            "cfgScale",
            "CFG scale",
            "guidance",
            "Guidance",
            "scale",
        ]),
    );
    let size = text_of(&["size", "Size"]).or_else(|| {
        let w = text_of(&["width"])?;
        let h = text_of(&["height"])?;
        Some(format!("{w} × {h}"))
    });
    push("Size", size);
    push("Model hash", text_of(&["model_hash", "Model hash"]));
    push("VAE", text_of(&["vae", "VAE"]));
    push("Denoise", text_of(&["denoise", "Denoising strength"]));
    push("Version", text_of(&["version", "Version"]));

    if prompt.is_empty() && negative.is_empty() && checkpoint.is_empty() && meta.is_empty() {
        // Not generation metadata (e.g. some unrelated JSON comment).
        return None;
    }

    let mut loras = parse_lora_tags(&prompt);
    if let Some(arr) = obj
        .get("loras")
        .or_else(|| obj.get("resources"))
        .and_then(Value::as_array)
    {
        for item in arr {
            let Some(lo) = item.as_object() else { continue };
            let Some(name) = lo.get("name").and_then(Value::as_str) else {
                continue;
            };
            let value = lo
                .get("value")
                .or_else(|| lo.get("weight"))
                .or_else(|| lo.get("strength"))
                .and_then(json_scalar_text)
                .unwrap_or_else(|| "1".to_string());
            push_lora(&mut loras, &mut HashSet::new(), name, &value);
            if loras.len() >= MAX_LORAS {
                break;
            }
        }
    }
    let base_model = if !base_model_setting.is_empty() {
        base_model_setting
    } else {
        let mut hints = Vec::new();
        if !checkpoint.is_empty() {
            hints.push(checkpoint.clone());
        }
        hints.extend(loras.iter().map(|l| l.name.clone()));
        infer_base_model(&hints)
    };

    let looks_comfy = obj.keys().any(|k| {
        k.eq_ignore_ascii_case("workflow")
            || k.eq_ignore_ascii_case("extra_data")
            || k.eq_ignore_ascii_case("prompt_id")
    });

    Some(ImageMetadata {
        engine: if looks_comfy { "ComfyUI" } else { "A1111" }.to_string(),
        prompt,
        negative_prompt: negative,
        checkpoint,
        base_model,
        loras,
        meta,
        promptshelf: None,
        workflow_graph: None,
    })
}

fn json_scalar_text(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_string())
        }
        Value::Number(n) => Some(fmt_num(n.as_f64()?)),
        Value::Bool(b) => Some(if *b { "true" } else { "false" }.to_string()),
        _ => None,
    }
}

// ---------------------------------------------------------------- ComfyUI graphs

type Nodes<'a> = &'a serde_json::Map<String, Value>;

fn is_api_graph(obj: &serde_json::Map<String, Value>) -> bool {
    !obj.is_empty()
        && obj
            .values()
            .all(|v| v.is_object() && v.get("class_type").is_some())
}

fn node_class(node: &Value) -> &str {
    node.get("class_type").and_then(Value::as_str).unwrap_or("")
}

fn node_inputs(node: &Value) -> Option<&serde_json::Map<String, Value>> {
    node.get("inputs").and_then(Value::as_object)
}

fn link_id(v: &Value) -> Option<String> {
    let arr = v.as_array()?;
    if arr.len() != 2 || !arr[1].is_number() {
        return None;
    }
    if let Some(s) = arr[0].as_str() {
        return Some(s.to_string());
    }
    arr[0].as_i64().map(|n| n.to_string())
}

fn fmt_num(n: f64) -> String {
    if !n.is_finite() {
        return String::new();
    }
    if n.fract().abs() < f64::EPSILON && n.abs() < 1e18 {
        format!("{}", n as i64)
    } else {
        let s = format!("{n}");
        s
    }
}

fn fmt_weight(raw: &str) -> String {
    let t = raw.trim();
    if let Ok(f) = t.parse::<f64>() {
        if f.is_finite() {
            return fmt_num(f);
        }
    }
    t.to_string()
}

fn asset_name(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw)
        .trim()
        .trim_matches('"');
    let lower = base.to_ascii_lowercase();
    for ext in [
        ".safetensors",
        ".gguf",
        ".ckpt",
        ".pt",
        ".pth",
        ".bin",
        ".sft",
    ] {
        if lower.ends_with(ext) {
            return base[..base.len() - ext.len()].trim().to_string();
        }
    }
    base.to_string()
}

fn resolve_scalar(
    v: &Value,
    nodes: Nodes,
    depth: usize,
    seen: &mut HashSet<String>,
) -> Option<String> {
    if depth > 32 {
        return None;
    }
    match v {
        Value::String(s) => {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_string())
        }
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(i.to_string())
            } else if let Some(u) = n.as_u64() {
                Some(u.to_string())
            } else {
                n.as_f64().map(fmt_num)
            }
        }
        Value::Bool(b) => Some(if *b { "true" } else { "false" }.to_string()),
        Value::Array(_) => {
            let id = link_id(v)?;
            if depth > 0 && !seen.insert(id.clone()) {
                return None;
            }
            if depth == 0 {
                seen.insert(id.clone());
            }
            let res = (|| {
                let node = nodes.get(&id)?;
                let inputs = node_inputs(node)?;
                for k in [
                    "value",
                    "seed",
                    "noise_seed",
                    "int",
                    "number",
                    "float",
                    "string",
                    "text",
                ] {
                    if let Some(val) = inputs.get(k) {
                        if let Some(s) = resolve_scalar(val, nodes, depth + 1, seen) {
                            return Some(s);
                        }
                    }
                }
                None
            })();
            seen.remove(&id);
            res
        }
        _ => None,
    }
}

fn resolve_bool(v: &Value, nodes: Nodes, depth: usize, seen: &mut HashSet<String>) -> Option<bool> {
    if depth > 32 {
        return None;
    }
    match v {
        Value::Bool(b) => Some(*b),
        Value::Number(n) => n.as_i64().map(|i| i != 0),
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "enable" | "enabled" | "on" => Some(true),
            "false" | "0" | "no" | "disable" | "disabled" | "off" => Some(false),
            _ => None,
        },
        Value::Array(_) => {
            let id = link_id(v)?;
            if !seen.insert(id.clone()) {
                return None;
            }
            let res = (|| {
                let node = nodes.get(&id)?;
                let class = node_class(node);
                let inputs = node_inputs(node)?;
                if class.contains("Boolean") || class.contains("Switch") {
                    if let Some(val) = inputs.get("value").or_else(|| inputs.get("boolean")) {
                        return resolve_bool(val, nodes, depth + 1, seen);
                    }
                }
                let s = resolve_scalar(v, nodes, depth + 1, seen)?;
                match s.trim().to_ascii_lowercase().as_str() {
                    "true" | "1" | "yes" | "enable" | "enabled" | "on" => Some(true),
                    "false" | "0" | "no" | "disable" | "disabled" | "off" => Some(false),
                    _ => None,
                }
            })();
            seen.remove(&id);
            res
        }
        _ => None,
    }
}

fn resolve_text(
    v: &Value,
    nodes: Nodes,
    depth: usize,
    seen: &mut HashSet<String>,
) -> Option<String> {
    if depth > 32 {
        return None;
    }
    if let Some(s) = v.as_str() {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_string());
    }
    let id = link_id(v)?;
    if !seen.insert(id.clone()) {
        return None;
    }
    let res = resolve_node_text(&id, nodes, depth + 1, seen);
    seen.remove(&id);
    res
}

fn text_from_inputs(
    inputs: &serde_json::Map<String, Value>,
    keys: &[&str],
    nodes: Nodes,
    depth: usize,
    seen: &mut HashSet<String>,
) -> Option<String> {
    for k in keys {
        if let Some(val) = inputs.get(*k) {
            if let Some(t) = resolve_text(val, nodes, depth, seen) {
                return Some(t);
            }
        }
    }
    None
}

fn resolve_node_text(
    id: &str,
    nodes: Nodes,
    depth: usize,
    seen: &mut HashSet<String>,
) -> Option<String> {
    let node = nodes.get(id)?;
    let class = node_class(node);
    let inputs = node_inputs(node)?;

    // The generated text is not stored in the graph, only the request prompt;
    // return None so a switch around it falls back to the user's source text.
    if class == "TextGenerate" {
        return None;
    }

    if class.contains("Concatenate") || class.contains("Concat") {
        let delimiter = inputs
            .get("delimiter")
            .and_then(|d| d.as_str())
            .unwrap_or("");
        let mut parts: Vec<String> = Vec::new();
        for k in [
            "string_a", "string_b", "string_c", "string_d", "text_a", "text_b", "a", "b",
        ] {
            if let Some(val) = inputs.get(k) {
                if let Some(t) = resolve_text(val, nodes, depth, seen) {
                    if !t.is_empty() {
                        parts.push(t);
                    }
                }
            }
        }
        if parts.is_empty() {
            return None;
        }
        return Some(parts.join(delimiter));
    }

    if class.contains("Switch") {
        let flag = inputs
            .get("switch")
            .or_else(|| inputs.get("boolean"))
            .or_else(|| inputs.get("condition"))
            .or_else(|| inputs.get("value"))
            .and_then(|v| resolve_bool(v, nodes, depth, seen))
            .unwrap_or(false);
        let (first, second): (&[&str], &[&str]) = if flag {
            (
                &["on_true", "input_true", "true", "true_value", "if_true"],
                &[
                    "on_false",
                    "input_false",
                    "false",
                    "false_value",
                    "if_false",
                ],
            )
        } else {
            (
                &[
                    "on_false",
                    "input_false",
                    "false",
                    "false_value",
                    "if_false",
                ],
                &["on_true", "input_true", "true", "true_value", "if_true"],
            )
        };
        if let Some(t) = text_from_inputs(inputs, first, nodes, depth, seen) {
            return Some(t);
        }
        return text_from_inputs(inputs, second, nodes, depth, seen);
    }

    if class.starts_with("Primitive")
        || class == "StringConstant"
        || class == "StringConstantMultiline"
        || class == "String Literal"
        || class == "String"
        || class == "Text"
    {
        for k in ["value", "string", "text"] {
            if let Some(val) = inputs.get(k) {
                if let Some(s) = resolve_scalar(val, nodes, depth, seen) {
                    return Some(s);
                }
            }
        }
        return None;
    }

    if class.contains("CLIPTextEncode")
        || class.contains("TextEncode")
        || class == "BNK_CLIPTextEncodeAdvanced"
        || class == "CLIPTextEncodeFlux"
    {
        return text_from_inputs(
            inputs,
            &["text", "text_g", "text_l", "prompt", "positive"],
            nodes,
            depth,
            seen,
        );
    }

    // Unknown helper node: follow the obvious text passthrough inputs.
    text_from_inputs(
        inputs,
        &["value", "text", "string", "text_value"],
        nodes,
        depth,
        seen,
    )
}

fn resolve_conditioning_text(
    v: &Value,
    nodes: Nodes,
    depth: usize,
    seen: &mut HashSet<String>,
) -> Option<String> {
    if depth > 32 {
        return None;
    }
    if let Some(s) = v.as_str() {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_string());
    }
    let id = link_id(v)?;
    if !seen.insert(id.clone()) {
        return None;
    }
    let res = (|| {
        let node = nodes.get(&id)?;
        let class = node_class(node);
        let inputs = node_inputs(node)?;

        if class.contains("ZeroOut") {
            return None;
        }
        if class.contains("CLIPTextEncode")
            || class.contains("TextEncode")
            || class == "BNK_CLIPTextEncodeAdvanced"
            || class == "CLIPTextEncodeFlux"
        {
            return text_from_inputs(
                inputs,
                &["text", "text_g", "text_l", "prompt", "positive"],
                nodes,
                depth,
                seen,
            );
        }
        if class.contains("Guider") {
            for k in ["conditioning", "positive"] {
                if let Some(val) = inputs.get(k) {
                    if let Some(t) = resolve_conditioning_text(val, nodes, depth + 1, seen) {
                        return Some(t);
                    }
                }
            }
            return None;
        }
        // pass-through conditioning nodes: ControlNetApply, SetArea, Combine, …
        for k in [
            "conditioning",
            "conditioning_1",
            "conditioning_to",
            "conditioning_2",
            "conditioning_3",
            "positive",
        ] {
            if let Some(val) = inputs.get(k) {
                if let Some(t) = resolve_conditioning_text(val, nodes, depth + 1, seen) {
                    return Some(t);
                }
            }
        }
        None
    })();
    seen.remove(&id);
    res
}

fn is_sampler_class(class: &str) -> bool {
    if class.contains("KSamplerSelect") || class.contains("SamplerSelect") {
        return false;
    }
    class.contains("KSampler")
        || matches!(
            class,
            "SamplerCustom" | "SamplerCustomAdvanced" | "SamplerCustomModelMixture"
        )
}

fn id_key(id: &str) -> (u64, String) {
    let first = id.split(':').next().unwrap_or(id);
    let n = first.parse::<u64>().unwrap_or(u64::MAX);
    (n, id.to_string())
}

fn sampler_rank(node: &Value) -> u8 {
    let Some(inputs) = node_inputs(node) else {
        return 0;
    };
    let start = inputs
        .get("start_at_step")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let denoise = inputs.get("denoise").and_then(|v| v.as_f64());
    let secondary = start > 0 || denoise.map(|d| d < 0.99).unwrap_or(false);
    u8::from(secondary)
}

fn sampler_prompts(node: &Value, nodes: Nodes) -> (Option<String>, Option<String>) {
    let Some(inputs) = node_inputs(node) else {
        return (None, None);
    };
    let mut pos_v = inputs.get("positive").cloned();
    let mut neg_v = inputs.get("negative").cloned();
    if pos_v.is_none() || neg_v.is_none() {
        if let Some(guider_link) = inputs.get("guider") {
            if let Some(gid) = link_id(guider_link) {
                if let Some(guider) = nodes.get(&gid) {
                    if let Some(gi) = node_inputs(guider) {
                        if pos_v.is_none() {
                            pos_v = gi
                                .get("positive")
                                .or_else(|| gi.get("conditioning"))
                                .cloned();
                        }
                        if neg_v.is_none() {
                            neg_v = gi.get("negative").cloned();
                        }
                    }
                }
            }
        }
    }
    let pos = pos_v.and_then(|v| resolve_conditioning_text(&v, nodes, 0, &mut HashSet::new()));
    let neg = neg_v.and_then(|v| resolve_conditioning_text(&v, nodes, 0, &mut HashSet::new()));
    (pos, neg)
}

fn sampler_meta(sampler: &Value, nodes: Nodes) -> Vec<MetaItem> {
    let Some(inputs) = node_inputs(sampler) else {
        return Vec::new();
    };
    let get = |key: &str| -> Option<String> {
        inputs
            .get(key)
            .and_then(|v| resolve_scalar(v, nodes, 0, &mut HashSet::new()))
    };
    let mut meta: Vec<MetaItem> = Vec::new();
    let mut push = |k: &str, v: Option<String>| {
        if let Some(v) = v {
            let v = v.trim().to_string();
            if !v.is_empty() && meta.len() < MAX_META_ROWS {
                meta.push(MetaItem {
                    k: k.to_string(),
                    v,
                });
            }
        }
    };
    push("Seed", get("seed").or_else(|| get("noise_seed")));
    push("Steps", get("steps"));
    push("Sampler", get("sampler_name"));
    push("Scheduler", get("scheduler"));
    push("CFG", get("cfg"));
    if let Some(denoise) = get("denoise") {
        let is_one = denoise
            .parse::<f64>()
            .map(|d| (d - 1.0).abs() < 1e-6)
            .unwrap_or(false);
        if !is_one {
            push("Denoise", Some(denoise));
        }
    }
    if let Some(size) = sampler_size(sampler, nodes) {
        push("Size", Some(size));
    }
    meta
}

fn node_size(node: &Value, nodes: Nodes) -> Option<String> {
    let inputs = node_inputs(node)?;
    let w = inputs.get("width")?;
    let h = inputs.get("height")?;
    let w = resolve_scalar(w, nodes, 0, &mut HashSet::new())?;
    let h = resolve_scalar(h, nodes, 0, &mut HashSet::new())?;
    Some(format!("{w} × {h}"))
}

fn sampler_size(sampler: &Value, nodes: Nodes) -> Option<String> {
    let inputs = node_inputs(sampler)?;
    if let Some(latent_id) = inputs.get("latent_image").and_then(link_id) {
        if let Some(node) = nodes.get(&latent_id) {
            if let Some(size) = node_size(node, nodes) {
                return Some(size);
            }
        }
    }
    let mut ids: Vec<&String> = nodes.keys().collect();
    ids.sort_by_key(|id| id_key(id));
    for id in ids {
        if let Some(size) = node_size(&nodes[id], nodes) {
            return Some(size);
        }
    }
    None
}

fn push_lora(out: &mut Vec<Lora>, seen: &mut HashSet<String>, name: &str, weight: &str) {
    if out.len() >= MAX_LORAS {
        return;
    }
    let name = name.trim();
    if name.is_empty() || name.len() > 64 {
        return;
    }
    if !seen.insert(name.to_lowercase()) {
        return;
    }
    let value = fmt_weight(weight);
    out.push(Lora {
        name: name.to_string(),
        value: if value.is_empty() {
            "1".to_string()
        } else {
            value
        },
        url: None,
        kind: None,
    });
}

fn loras_from_nodes(nodes: Nodes) -> Vec<Lora> {
    let mut out: Vec<Lora> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut ids: Vec<&String> = nodes.keys().collect();
    ids.sort_by_key(|id| id_key(id));
    for id in ids {
        if out.len() >= MAX_LORAS {
            break;
        }
        let node = &nodes[id];
        let class = node_class(node).to_ascii_lowercase();
        if !(class.contains("lora") || class.contains("lycoris")) {
            continue;
        }
        let Some(inputs) = node_inputs(node) else {
            continue;
        };
        // LoraLoader / LoraLoaderModelOnly
        if let Some(raw_name) = inputs
            .get("lora_name")
            .or_else(|| inputs.get("lora"))
            .and_then(Value::as_str)
        {
            let strength = inputs
                .get("strength_model")
                .or_else(|| inputs.get("strength"))
                .and_then(|v| resolve_scalar(v, nodes, 0, &mut HashSet::new()))
                .unwrap_or_else(|| "1".to_string());
            push_lora(&mut out, &mut seen, &asset_name(raw_name), &strength);
        }
        // Power Lora Loader (rgthree): { "lora_1": { on, lora, strength }, … }
        let mut keys: Vec<&String> = inputs.keys().collect();
        keys.sort();
        for key in keys {
            let Some(obj) = inputs.get(key).and_then(Value::as_object) else {
                continue;
            };
            let Some(raw_name) = obj.get("lora").and_then(Value::as_str) else {
                continue;
            };
            let on = obj.get("on").and_then(Value::as_bool).unwrap_or(true);
            if !on {
                continue;
            }
            let strength = obj
                .get("strength")
                .or_else(|| obj.get("strength_model"))
                .and_then(json_scalar_text)
                .unwrap_or_else(|| "1".to_string());
            push_lora(&mut out, &mut seen, &asset_name(raw_name), &strength);
            if out.len() >= MAX_LORAS {
                break;
            }
        }
    }
    out
}

fn checkpoint_from_nodes(nodes: Nodes) -> String {
    let mut ids: Vec<&String> = nodes.keys().collect();
    ids.sort_by_key(|id| id_key(id));
    let find = |family: u8| -> String {
        for id in &ids {
            let node = &nodes[id.as_str()];
            let class = node_class(node);
            let is_checkpoint =
                class.contains("CheckpointLoader") || class == "CheckpointLoader|pysssss";
            let is_unet = class.contains("UnetLoader") || class.contains("UNETLoader");
            let wanted = if family == 0 { is_checkpoint } else { is_unet };
            if !wanted {
                continue;
            }
            let Some(inputs) = node_inputs(node) else {
                continue;
            };
            let raw = inputs
                .get("ckpt_name")
                .or_else(|| inputs.get("unet_name"))
                .and_then(|v| resolve_scalar(v, nodes, 0, &mut HashSet::new()));
            if let Some(raw) = raw {
                let name = asset_name(&raw);
                if !name.is_empty() {
                    return name;
                }
            }
        }
        String::new()
    };
    let checkpoint = find(0);
    if !checkpoint.is_empty() {
        checkpoint
    } else {
        find(1)
    }
}

fn vae_from_nodes(nodes: Nodes) -> String {
    let mut ids: Vec<&String> = nodes.keys().collect();
    ids.sort_by_key(|id| id_key(id));
    for id in ids {
        let node = &nodes[id.as_str()];
        if !node_class(node).contains("VAELoader") {
            continue;
        }
        let Some(inputs) = node_inputs(node) else {
            continue;
        };
        if let Some(raw) = inputs.get("vae_name").and_then(Value::as_str) {
            let name = asset_name(raw);
            if !name.is_empty() {
                return name;
            }
        }
    }
    String::new()
}

fn base_model_hints(nodes: Nodes, checkpoint: &str, loras: &[Lora]) -> Vec<String> {
    let mut hints: Vec<String> = Vec::new();
    let mut ids: Vec<&String> = nodes.keys().collect();
    ids.sort_by_key(|id| id_key(id));
    for id in ids {
        let node = &nodes[id.as_str()];
        let class = node_class(node);
        if class.contains("CLIPLoader") {
            if let Some(inputs) = node_inputs(node) {
                if let Some(t) = inputs.get("type").and_then(Value::as_str) {
                    hints.push(t.to_string());
                }
                if let Some(n) = inputs.get("clip_name").and_then(Value::as_str) {
                    hints.push(n.to_string());
                }
            }
        }
    }
    if !checkpoint.is_empty() {
        hints.push(checkpoint.to_string());
    }
    hints.extend(loras.iter().map(|l| l.name.clone()));
    hints
}

/// Best-effort base model family from the checkpoint / loras / CLIP loader
/// type, matching the canonical labels the shelf filters by.
pub(crate) fn infer_base_model(hints: &[String]) -> String {
    let joined = hints.join(" ").to_ascii_lowercase();
    if joined.contains("krea") {
        return "Krea 2".to_string();
    }
    if joined.contains("illustrious") {
        return "Illustrious".to_string();
    }
    if joined.contains("pony") {
        return "Pony".to_string();
    }
    if joined.contains("flux") {
        return "Flux.1 D".to_string();
    }
    if joined.contains("sdxl") {
        return "SDXL 1.0".to_string();
    }
    if joined.contains("sd15")
        || joined.contains("sd_15")
        || joined.contains("sd1.5")
        || joined.contains("v1-5")
    {
        return "SD 1.5".to_string();
    }
    String::new()
}

/// Parse a ComfyUI API-format graph (`prompt` PNG chunk).
fn parse_comfy_api(
    nodes: &serde_json::Map<String, Value>,
    workflow_hint: Option<&str>,
) -> Option<ImageMetadata> {
    let mut samplers: Vec<(&String, &Value)> = nodes
        .iter()
        .filter(|(_, node)| is_sampler_class(node_class(node)))
        .collect();
    samplers.sort_by(|a, b| {
        sampler_rank(a.1)
            .cmp(&sampler_rank(b.1))
            .then_with(|| id_key(a.0).cmp(&id_key(b.0)))
    });

    let mut positive = String::new();
    let mut negative = String::new();
    let mut primary: Option<&Value> = None;
    for (_, sampler) in &samplers {
        let (pos, neg) = sampler_prompts(sampler, nodes);
        if let Some(pos) = pos {
            if !pos.trim().is_empty() {
                positive = pos.trim().to_string();
                negative = neg.unwrap_or_default().trim().to_string();
                if negative == positive {
                    negative.clear();
                }
                primary = Some(sampler);
                break;
            }
        }
    }

    if positive.is_empty() {
        // Fallback: literal/resolved text encoders; a node titled "negative"
        // (or the shorter of two prompts when one looks negative) loses.
        let mut ids: Vec<&String> = nodes.keys().collect();
        ids.sort_by_key(|id| id_key(id));
        let mut candidates: Vec<(String, String)> = Vec::new();
        for id in ids {
            let node = &nodes[id.as_str()];
            let class = node_class(node);
            if !(class.contains("CLIPTextEncode") || class.contains("TextEncode")) {
                continue;
            }
            let Some(inputs) = node_inputs(node) else {
                continue;
            };
            let text = text_from_inputs(
                inputs,
                &["text", "text_g", "text_l", "prompt"],
                nodes,
                0,
                &mut HashSet::new(),
            );
            let Some(text) = text else { continue };
            let title = node
                .get("_meta")
                .and_then(|m| m.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            candidates.push((title, text));
        }
        let is_neg = |title: &str| {
            title.contains("neg") || title.contains("负面") || title.contains("негат")
        };
        for (title, text) in &candidates {
            if is_neg(title) && !text.trim().is_empty() {
                negative = text.trim().to_string();
                break;
            }
        }
        for (title, text) in &candidates {
            if !is_neg(title) && text.trim().len() > positive.len() {
                positive = text.trim().to_string();
            }
        }
        if positive.is_empty() && !candidates.is_empty() {
            positive = candidates[0].1.trim().to_string();
        }
        if primary.is_none() && !samplers.is_empty() {
            primary = Some(samplers[0].1);
        }
    }

    let mut loras = loras_from_nodes(nodes);
    {
        let mut seen: HashSet<String> = loras.iter().map(|l| l.name.to_lowercase()).collect();
        for l in parse_lora_tags(&positive) {
            push_lora(&mut loras, &mut seen, &l.name, &l.value);
        }
    }
    let checkpoint = checkpoint_from_nodes(nodes);
    let vae = vae_from_nodes(nodes);
    let base_model = infer_base_model(&base_model_hints(nodes, &checkpoint, &loras));

    let mut meta = primary.map(|s| sampler_meta(s, nodes)).unwrap_or_default();
    if !vae.is_empty() && meta.len() < MAX_META_ROWS && !meta.iter().any(|m| m.k == "VAE") {
        meta.push(MetaItem {
            k: "VAE".to_string(),
            v: vae,
        });
    }
    if meta.len() > MAX_META_ROWS {
        meta.truncate(MAX_META_ROWS);
    }

    let has_any = !positive.is_empty()
        || !negative.is_empty()
        || !checkpoint.is_empty()
        || !loras.is_empty()
        || !meta.is_empty();
    if !has_any {
        // An API graph with only the UI `workflow` chunk may still be useful.
        if let Some(wf) = workflow_hint {
            return parse_comfy_workflow_str(wf);
        }
        return None;
    }

    Some(ImageMetadata {
        engine: "ComfyUI".to_string(),
        prompt: positive,
        negative_prompt: negative,
        checkpoint,
        base_model,
        loras,
        meta,
        promptshelf: None,
        workflow_graph: None,
    })
}

fn parse_comfy_workflow_str(raw: &str) -> Option<ImageMetadata> {
    let value: Value = serde_json::from_str(raw).ok()?;
    parse_comfy_workflow_value(&value)
}

fn widget_text(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_string())
        }
        Value::Number(n) => n.as_f64().map(fmt_num),
        Value::Bool(b) => Some((*b).to_string()),
        _ => None,
    }
}

/// Fallback for files carrying only the ComfyUI UI workflow (`workflow`
/// chunk): widgets are positional and connections are link ids, so this reads
/// literal widget values and skips muted/bypassed nodes (`mode != 0`).
fn parse_comfy_workflow_value(root: &Value) -> Option<ImageMetadata> {
    let nodes = root.get("nodes")?.as_array()?;
    let active = |n: &Value| n.get("mode").and_then(Value::as_i64).unwrap_or(0) == 0;

    let mut prompt_candidates: Vec<(String, String)> = Vec::new();
    let mut negative = String::new();
    let mut checkpoint = String::new();
    let mut vae = String::new();
    let mut loras: Vec<Lora> = Vec::new();
    let mut seen_loras: HashSet<String> = HashSet::new();
    let mut samplers: Vec<&Value> = Vec::new();
    let mut base_hints: Vec<String> = Vec::new();

    for node in nodes {
        if !active(node) {
            continue;
        }
        let kind = node.get("type").and_then(Value::as_str).unwrap_or("");
        let title = node
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let widgets = node.get("widgets_values");
        let arr = widgets.and_then(Value::as_array);

        if kind.contains("CLIPLoader") {
            if let Some(t) = arr.and_then(|a| widget_text(a.get(0))) {
                base_hints.push(t);
            }
            if let Some(obj) = widgets.and_then(Value::as_object) {
                if let Some(t) = obj.get("type").and_then(Value::as_str) {
                    base_hints.push(t.to_string());
                }
            }
        } else if kind.contains("CLIPTextEncode")
            || kind == "BNK_CLIPTextEncodeAdvanced"
            || kind == "CLIPTextEncodeFlux"
        {
            if let Some(text) = arr.and_then(|a| widget_text(a.get(0))) {
                prompt_candidates.push((title, text));
            }
        } else if kind.contains("CheckpointLoader") && checkpoint.is_empty() {
            if let Some(name) = arr.and_then(|a| widget_text(a.get(0))) {
                checkpoint = asset_name(&name);
            }
        } else if (kind.contains("UnetLoader") || kind.contains("UNETLoader"))
            && checkpoint.is_empty()
        {
            if let Some(name) = arr.and_then(|a| widget_text(a.get(0))) {
                checkpoint = asset_name(&name);
            }
        } else if kind.contains("VAELoader") && vae.is_empty() {
            if let Some(name) = arr.and_then(|a| widget_text(a.get(0))) {
                vae = asset_name(&name);
            }
        } else if kind.contains("LoraLoader") {
            if let Some(a) = arr {
                if let Some(name) = widget_text(a.get(0)) {
                    let strength = widget_text(a.get(1)).unwrap_or_else(|| "1".to_string());
                    push_lora(&mut loras, &mut seen_loras, &asset_name(&name), &strength);
                }
            }
        } else if kind.to_ascii_lowercase().contains("lora") {
            // Power Lora Loader: widgets_values is an array mixing header
            // objects with `{ on, lora, strength }` entries.
            if let Some(a) = arr {
                for item in a {
                    let Some(obj) = item.as_object() else {
                        continue;
                    };
                    let Some(raw_name) = obj.get("lora").and_then(Value::as_str) else {
                        continue;
                    };
                    if !obj.get("on").and_then(Value::as_bool).unwrap_or(true) {
                        continue;
                    }
                    let strength = obj
                        .get("strength")
                        .and_then(json_scalar_text)
                        .unwrap_or_else(|| "1".to_string());
                    push_lora(
                        &mut loras,
                        &mut seen_loras,
                        &asset_name(raw_name),
                        &strength,
                    );
                }
            }
        } else if kind.contains("KSampler") || kind == "SamplerCustom" {
            samplers.push(node);
        }
    }

    let is_neg =
        |title: &str| title.contains("neg") || title.contains("负面") || title.contains("негат");
    let mut positive = String::new();
    for (title, text) in &prompt_candidates {
        if is_neg(title) && negative.is_empty() {
            negative = text.clone();
        } else if !is_neg(title) && text.len() > positive.len() {
            positive = text.clone();
        }
    }
    prompt_candidates.clear();

    let mut meta: Vec<MetaItem> = Vec::new();
    let mut push = |k: &str, v: Option<String>| {
        if let Some(v) = v {
            if !v.is_empty() && meta.len() < MAX_META_ROWS {
                meta.push(MetaItem {
                    k: k.to_string(),
                    v,
                });
            }
        }
    };
    // Positional KSampler widgets: KSampler [seed, control, steps, cfg,
    // sampler, scheduler, denoise]; KSamplerAdvanced adds add_noise at the
    // front. Prefer plain KSampler when both exist.
    samplers.sort_by_key(|n| {
        let kind = n.get("type").and_then(Value::as_str).unwrap_or("");
        u8::from(kind.contains("Advanced"))
    });
    if let Some(sampler) = samplers.first() {
        let kind = sampler.get("type").and_then(Value::as_str).unwrap_or("");
        if let Some(a) = sampler.get("widgets_values").and_then(Value::as_array) {
            let off = usize::from(kind.contains("Advanced"));
            let seed_idx = if off == 1 { 1 } else { 0 };
            push("Seed", widget_text(a.get(seed_idx)));
            push("Steps", widget_text(a.get(seed_idx + 2)));
            push("CFG", widget_text(a.get(seed_idx + 3)));
            push("Sampler", widget_text(a.get(seed_idx + 4)));
            push("Scheduler", widget_text(a.get(seed_idx + 5)));
            if off == 0 {
                if let Some(d) = widget_text(a.get(6)) {
                    let is_one = d
                        .parse::<f64>()
                        .map(|x| (x - 1.0).abs() < 1e-6)
                        .unwrap_or(false);
                    if !is_one {
                        push("Denoise", Some(d));
                    }
                }
            }
        }
    }
    // latent size: first EmptyLatentImage/EmptySD3LatentImage widgets [w, h, batch]
    for node in nodes {
        if !active(node) {
            continue;
        }
        let kind = node.get("type").and_then(Value::as_str).unwrap_or("");
        if kind.starts_with("Empty") && kind.contains("Latent") {
            if let Some(a) = node.get("widgets_values").and_then(Value::as_array) {
                if let (Some(w), Some(h)) = (widget_text(a.get(0)), widget_text(a.get(1))) {
                    push("Size", Some(format!("{w} × {h}")));
                    break;
                }
            }
        }
    }
    push("VAE", (!vae.is_empty()).then(|| vae.clone()));

    let mut seen: HashSet<String> = loras.iter().map(|l| l.name.to_lowercase()).collect();
    for l in parse_lora_tags(&positive) {
        push_lora(&mut loras, &mut seen, &l.name, &l.value);
    }
    if !checkpoint.is_empty() {
        base_hints.push(checkpoint.clone());
    }
    base_hints.extend(loras.iter().map(|l| l.name.clone()));
    let base_model = infer_base_model(&base_hints);

    let has_any = !positive.is_empty()
        || !negative.is_empty()
        || !checkpoint.is_empty()
        || !loras.is_empty()
        || !meta.is_empty();
    if !has_any {
        return None;
    }
    Some(ImageMetadata {
        engine: "ComfyUI".to_string(),
        prompt: positive,
        negative_prompt: negative,
        checkpoint,
        base_model,
        loras,
        meta,
        promptshelf: None,
        workflow_graph: None,
    })
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_a1111_parameters() {
        let text = "masterpiece, best quality, 1girl\n<lora:add_detail:0.7>\nNegative prompt: lowres, bad hands\nSteps: 30, Sampler: DPM++ 2M Karras, Schedule type: Karras, CFG scale: 7, Seed: 12345, Size: 512x768, Model hash: abc123, Model: dreamshaper_8, VAE: vae-ft-mse, Clip skip: 2, ADetailer prompt: \"a cat, dog: thing\", Lora hashes: \"add_detail: 1a2b\"";
        let m = parse_a1111(text, true).expect("metadata");
        assert_eq!(m.engine, "A1111");
        assert_eq!(
            m.prompt,
            "masterpiece, best quality, 1girl\n<lora:add_detail:0.7>"
        );
        assert_eq!(m.negative_prompt, "lowres, bad hands");
        assert_eq!(m.checkpoint, "dreamshaper_8");
        assert_eq!(m.loras.len(), 1);
        assert_eq!(m.loras[0].name, "add_detail");
        assert_eq!(m.loras[0].value, "0.7");
        let get = |k: &str| m.meta.iter().find(|x| x.k == k).map(|x| x.v.as_str());
        assert_eq!(get("Steps"), Some("30"));
        assert_eq!(get("Sampler"), Some("DPM++ 2M Karras"));
        assert_eq!(get("Scheduler"), Some("Karras"));
        assert_eq!(get("CFG"), Some("7"));
        assert_eq!(get("Seed"), Some("12345"));
        assert_eq!(get("Size"), Some("512x768"));
        assert_eq!(get("Model hash"), Some("abc123"));
        assert_eq!(get("VAE"), Some("vae-ft-mse"));
        assert_eq!(get("Clip skip"), Some("2"));
        assert!(m.meta.iter().all(|x| x.k != "Lora hashes"));
        // comma inside a quoted value stays in one setting
        assert!(m
            .meta
            .iter()
            .any(|x| x.k == "Adetailer Prompt" && x.v.contains("a cat, dog: thing")));
    }

    #[test]
    fn rejects_plain_camera_comment() {
        assert!(parse_a1111("Just a holiday photo", true).is_none());
        assert!(parse_a1111("Just a holiday photo", false).is_some());
    }

    #[test]
    fn resolves_comfy_switch_and_concatenate_chain() {
        let graph = json!({
            "3": {"class_type": "CLIPLoader", "inputs": {"clip_name": "Qwen-3-VL.safetensors", "type": "krea2"}},
            "12": {"class_type": "Seed (rgthree)", "inputs": {"seed": 831457883441574i64}},
            "16": {"class_type": "VAELoader", "inputs": {"vae_name": "qwenImageVAE_qwenImageVAE.safetensors"}},
            "68": {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": "lustifyNSFWCheckpoint_v10Krea2_q40.gguf"}},
            "119": {"class_type": "PrimitiveStringMultiline", "inputs": {"value": "user prompt text"}},
            "121": {"class_type": "PrimitiveBoolean", "inputs": {"value": false}},
            "122": {"class_type": "PrimitiveBoolean", "inputs": {"value": false}},
            "129": {"class_type": "PrimitiveStringMultiline", "inputs": {"value": ""}},
            "123:114": {"class_type": "PrimitiveStringMultiline", "inputs": {"value": "SYSTEM PROMPT RULES"}},
            "123:113": {"class_type": "StringConcatenate", "inputs": {"string_a": ["123:114", 0], "string_b": ["119", 0], "delimiter": ""}},
            "123:112": {"class_type": "TextGenerate", "inputs": {"prompt": ["123:113", 0], "clip": ["3", 0]}},
            "123:116": {"class_type": "ComfySwitchNode", "inputs": {"switch": ["121", 0], "on_false": ["119", 0], "on_true": ["123:112", 0]}},
            "123:117": {"class_type": "StringConcatenate", "inputs": {"string_a": ["123:116", 0], "string_b": ["129", 0], "delimiter": ", "}},
            "123:118": {"class_type": "ComfySwitchNode", "inputs": {"switch": ["122", 0], "on_false": ["123:116", 0], "on_true": ["123:117", 0]}},
            "123:8": {"class_type": "CLIPTextEncode", "inputs": {"text": ["123:118", 0], "clip": ["3", 0]}},
            "123:29": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["123:8", 0]}},
            "228": {"class_type": "EmptyLatentImage", "inputs": {"width": 832, "height": 1216, "batch_size": 1}},
            "236": {"class_type": "Power Lora Loader (rgthree)", "inputs": {
                "lora_1": {"on": true, "lora": "KREA2\\realism_engine_krea2_v3.1.safetensors", "strength": 0.4},
                "lora_2": {"on": false, "lora": "KREA2\\RealisticSnapshotKrea2V2.safetensors", "strength": 0.4},
                "lora_3": {"on": true, "lora": "KREA2\\Char\\Krea_2_Marceline.safetensors", "strength": 0.95}
            }},
            "123:6": {"class_type": "KSampler", "inputs": {"seed": ["12", 0], "steps": 4, "cfg": 1.0, "sampler_name": "euler", "scheduler": "sgm_uniform", "denoise": 1.0, "positive": ["123:8", 0], "negative": ["123:29", 0], "latent_image": ["228", 0]}},
            "157:150": {"class_type": "KSampler", "inputs": {"seed": 27499, "steps": 4, "cfg": 1.0, "sampler_name": "euler", "scheduler": "sgm_uniform", "denoise": 0.6, "positive": ["123:8", 0], "negative": ["123:29", 0], "latent_image": ["228", 0]}}
        });
        let nodes = graph.as_object().unwrap();
        assert!(is_api_graph(nodes));
        let m = parse_comfy_api(nodes, None).expect("metadata");
        assert_eq!(m.engine, "ComfyUI");
        // resolves switch → user prompt, not system prompt / generated text
        assert_eq!(m.prompt, "user prompt text");
        assert_eq!(m.negative_prompt, "");
        assert_eq!(m.checkpoint, "lustifyNSFWCheckpoint_v10Krea2_q40");
        assert_eq!(m.base_model, "Krea 2");
        assert_eq!(m.loras.len(), 2);
        assert_eq!(m.loras[0].name, "realism_engine_krea2_v3.1");
        assert_eq!(m.loras[0].value, "0.4");
        assert_eq!(m.loras[1].name, "Krea_2_Marceline");
        assert_eq!(m.loras[1].value, "0.95");
        let get = |k: &str| m.meta.iter().find(|x| x.k == k).map(|x| x.v.as_str());
        assert_eq!(get("Seed"), Some("831457883441574"));
        assert_eq!(get("Steps"), Some("4"));
        assert_eq!(get("Sampler"), Some("euler"));
        assert_eq!(get("Scheduler"), Some("sgm_uniform"));
        assert_eq!(get("CFG"), Some("1"));
        assert_eq!(get("Size"), Some("832 × 1216"));
        assert_eq!(get("VAE"), Some("qwenImageVAE_qwenImageVAE"));
        assert_eq!(get("Denoise"), None);
    }

    #[test]
    fn parses_standard_ksampler_workflow_with_power_lora() {
        let graph = json!({
            "202": {"class_type": "KSamplerAdvanced", "inputs": {"noise_seed": ["268", 0], "steps": 8, "cfg": 1.0, "sampler_name": "euler_ancestral", "scheduler": "ddim_uniform", "start_at_step": 0, "end_at_step": 8, "positive": ["264", 0], "negative": ["368", 0], "latent_image": ["261", 0]}},
            "211": {"class_type": "KSamplerAdvanced", "inputs": {"noise_seed": ["268", 0], "steps": 13, "cfg": 1.0, "sampler_name": "euler_ancestral", "scheduler": "ddim_uniform", "start_at_step": 8, "end_at_step": 999, "positive": ["264", 0], "negative": ["368", 0], "latent_image": ["202", 0]}},
            "264": {"class_type": "CLIPTextEncode", "inputs": {"text": "long positive prompt"}},
            "368": {"class_type": "CLIPTextEncode", "inputs": {"text": "selfie"}},
            "268": {"class_type": "Seed (rgthree)", "inputs": {"seed": 413275342339857i64}},
            "261": {"class_type": "EmptyLatentImage", "inputs": {"width": 896, "height": 1152, "batch_size": 1}},
            "372": {"class_type": "Power Lora Loader (rgthree)", "inputs": {
                "lora_1": {"on": true, "lora": "KREA2\\realism_engine_krea2_v3.1.safetensors", "strength": 0.4}
            }},
            "360": {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": "lustifyNSFWCheckpoint_v10Krea2_q40.gguf"}}
        });
        let m = parse_comfy_api(graph.as_object().unwrap(), None).expect("metadata");
        assert_eq!(m.prompt, "long positive prompt");
        assert_eq!(m.negative_prompt, "selfie");
        let get = |k: &str| m.meta.iter().find(|x| x.k == k).map(|x| x.v.as_str());
        // the base pass (start_at_step 0) wins over the upscale pass
        assert_eq!(get("Steps"), Some("8"));
        assert_eq!(get("Seed"), Some("413275342339857"));
        assert_eq!(get("Size"), Some("896 × 1152"));
    }

    #[test]
    fn parses_workflow_ui_fallback() {
        let wf = json!({
            "nodes": [
                {"id": 1, "type": "UnetLoaderGGUF", "mode": 0, "widgets_values": ["lustifyNSFWCheckpoint_v10Krea2_q40.gguf"]},
                {"id": 2, "type": "Power Lora Loader (rgthree)", "mode": 0, "widgets_values": [
                    {}, {"type": "PowerLoraLoaderHeaderWidget"},
                    {"on": true, "lora": "KREA2\\realism_engine_krea2_v3.1.safetensors", "strength": 0.4}
                ]},
                {"id": 3, "type": "Power Lora Loader (rgthree)", "mode": 4, "widgets_values": [
                    {}, {"on": true, "lora": "KREA2\\muted.safetensors", "strength": 1.0}
                ]},
                {"id": 4, "type": "CLIPTextEncode", "mode": 0, "widgets_values": ["a cat on a sofa"]},
                {"id": 5, "type": "CLIPTextEncode", "mode": 0, "title": "Negative", "widgets_values": ["blurry"]},
                {"id": 6, "type": "KSampler", "mode": 0, "widgets_values": [123456, "randomize", 20, 6.5, "euler", "normal", 1.0]},
                {"id": 7, "type": "EmptyLatentImage", "mode": 0, "widgets_values": [1024, 1024, 1]}
            ]
        });
        let m = parse_comfy_workflow_value(&wf).expect("metadata");
        assert_eq!(m.prompt, "a cat on a sofa");
        assert_eq!(m.negative_prompt, "blurry");
        assert_eq!(m.checkpoint, "lustifyNSFWCheckpoint_v10Krea2_q40");
        assert_eq!(m.base_model, "Krea 2");
        assert_eq!(m.loras.len(), 1);
        assert_eq!(m.loras[0].name, "realism_engine_krea2_v3.1");
        let get = |k: &str| m.meta.iter().find(|x| x.k == k).map(|x| x.v.as_str());
        assert_eq!(get("Seed"), Some("123456"));
        assert_eq!(get("Steps"), Some("20"));
        assert_eq!(get("CFG"), Some("6.5"));
        assert_eq!(get("Sampler"), Some("euler"));
        assert_eq!(get("Scheduler"), Some("normal"));
        assert_eq!(get("Size"), Some("1024 × 1024"));
    }

    #[test]
    fn decodes_exif_user_comment_charsets() {
        let ascii = b"ASCII\0\0\0Steps: 20, Sampler: Euler, Model: sdxl_base";
        assert!(decode_exif_bytes(ascii).starts_with("Steps: 20"));
        let mut utf16 = b"UNICODE\0".to_vec();
        for u in "Steps: 10".encode_utf16() {
            utf16.extend_from_slice(&u.to_be_bytes());
        }
        assert_eq!(decode_exif_bytes(&utf16), "Steps: 10");
        assert_eq!(decode_exif_bytes(b"plain utf8"), "plain utf8");
    }

    #[test]
    fn png_text_chunks_and_json_parameters_dispatch() {
        let prompt = json!({
            "1": {"class_type": "CLIPTextEncode", "inputs": {"text": "chunk prompt"}},
            "2": {"class_type": "KSampler", "inputs": {"seed": 7, "steps": 9, "cfg": 5.5, "sampler_name": "dpmpp", "scheduler": "karras", "positive": ["1", 0]}},
            "3": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "model.safetensors"}}
        })
        .to_string();
        let mut raw = RawMeta::default();
        raw.text.insert("prompt".to_string(), prompt);
        let m = metadata_from_parts(&raw.text, &[]).expect("metadata");
        assert_eq!(m.prompt, "chunk prompt");
        assert_eq!(m.checkpoint, "model");

        // A `parameters` chunk with JSON generation fields
        let mut raw = RawMeta::default();
        raw.text.insert(
            "parameters".to_string(),
            json!({"prompt": "json prompt", "negativePrompt": "bad", "steps": 25, "sampler": "Euler a", "cfg": 7, "seed": 42, "width": 640, "height": 960}).to_string(),
        );
        let m = metadata_from_parts(&raw.text, &[]).expect("metadata");
        assert_eq!(m.prompt, "json prompt");
        assert_eq!(m.negative_prompt, "bad");
        let get = |k: &str| m.meta.iter().find(|x| x.k == k).map(|x| x.v.as_str());
        assert_eq!(get("Size"), Some("640 × 960"));
        assert_eq!(get("Steps"), Some("25"));
    }

    #[test]
    fn extracts_png_text_ztxt_and_itxt_chunks() {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write;

        fn chunk(kind: &[u8], data: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(data);
            out.extend_from_slice(&[0, 0, 0, 0]); // CRC is not validated by the reader
            out
        }
        let zlib = |data: &[u8]| {
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
            enc.write_all(data).unwrap();
            enc.finish().unwrap()
        };

        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        // tEXt parameters
        png.extend(chunk(
            b"tEXt",
            b"parameters\0Steps: 20, Sampler: Euler, Model: foo\n1girl",
        ));
        // zTXt prompt
        let mut z = b"prompt\0\0".to_vec();
        z.extend(zlib(
            br#"{"1":{"class_type":"CLIPTextEncode","inputs":{"text":"zzz"}}}"#,
        ));
        png.extend(chunk(b"zTXt", &z));
        // iTXt uncompressed workflow
        let mut it = b"workflow\0\0\0\0\0".to_vec();
        it.extend_from_slice(br#"{"nodes":[]}"#);
        png.extend(chunk(b"iTXt", &it));
        png.extend(chunk(b"IDAT", &[]));

        let raw = extract_raw(&png);
        assert!(raw.text.get("parameters").unwrap().contains("Steps: 20"));
        assert!(raw.text.get("prompt").unwrap().contains("zzz"));
        assert_eq!(
            raw.text.get("workflow").map(String::as_str),
            Some(r#"{"nodes":[]}"#)
        );
    }

    /// Optional smoke test against a folder of real generated images:
    /// set `PROMPTSHELF_META_SAMPLES` to run it.
    #[test]
    fn optional_real_sample_folder() {
        let Ok(dir) = std::env::var("PROMPTSHELF_META_SAMPLES") else {
            return;
        };
        let mut checked = 0usize;
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(ext.as_str(), "png" | "webp" | "jpg" | "jpeg") {
                continue;
            }
            let m = read_metadata_file(&path)
                .unwrap_or_else(|| panic!("no metadata recognized in {}", path.display()));
            assert_eq!(
                m.engine,
                "ComfyUI",
                "unexpected engine in {}",
                path.display()
            );
            assert!(!m.prompt.is_empty(), "empty prompt in {}", path.display());
            assert!(
                !m.checkpoint.is_empty(),
                "empty checkpoint in {}",
                path.display()
            );
            assert!(
                !m.base_model.is_empty(),
                "empty base model in {}",
                path.display()
            );
            assert!(!m.meta.is_empty(), "empty params in {}", path.display());
            checked += 1;
        }
        assert!(checked > 0, "no images found in {dir}");
    }
}
