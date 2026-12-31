//! Portable PromptShelf card files.
//!
//! Exporting a card writes a PNG of its cover (or a paper placeholder when the
//! card has no images) with generator-readable metadata embedded:
//!
//! - `parameters` — A1111/Forge text built from the prompt, negative prompt,
//!   LoRA tags and "other metadata" rows;
//! - `workflow` (UI graph) or `prompt` (API graph) — the full ComfyUI graph
//!   when the card has a workflow;
//! - `promptshelf` — a private lossless JSON payload (note, tags, rating,
//!   prompt variants, LoRA links, workflow summary…) so dropping the PNG back
//!   into PromptShelf restores the whole card.
//!
//! Cards without a workflow still get `parameters` + `promptshelf`: generators
//! can consume the prompt/settings and PromptShelf can restore every field.

use crate::models::{es, CardDetail, ExportCardResult, PromptCardFile, WorkflowInfo};
use image::{DynamicImage, ImageReader};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;
use std::collections::HashSet;
use std::io::Cursor;
use std::path::{Path, PathBuf};

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

// ---------------------------------------------------------------- export

pub fn export_card_png_inner(
    dir: &Path,
    card_id: &str,
    requested_path: &Path,
) -> Result<ExportCardResult, String> {
    let detail = crate::cards::get_card_inner(dir, card_id)?;
    let out_path = normalize_png_path(requested_path);

    let source_key: Option<String> = {
        let conn = crate::store::open(dir)?;
        conn.query_row(
            "SELECT source_key FROM cards WHERE id = ?1",
            params![card_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(es)?
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    };

    let image = cover_image(dir, &detail).unwrap_or_else(placeholder_image);
    let base_png = encode_png(&image)?;

    let mut workflow_embedded = false;
    let mut workflow_error: Option<String> = None;
    let mut workflow_chunk: Option<(&'static str, String)> = None;
    if let Some(info) = &detail.workflow {
        match load_workflow_graph(dir, card_id, info) {
            Ok(raw) => {
                let key = if is_api_graph_str(&raw) { "prompt" } else { "workflow" };
                workflow_chunk = Some((key, raw));
                workflow_embedded = true;
            }
            Err(e) => workflow_error = Some(e),
        }
    }

    let payload = PromptCardFile {
        version: crate::models::prompt_card_version(),
        prompt: detail.prompt.clone(),
        variants: detail.variants.clone(),
        negative_prompt: detail.negative_prompt.clone(),
        note: detail.note.clone().unwrap_or_default(),
        rating: detail.rating,
        tags: detail.tags.clone(),
        loras: detail.loras.clone(),
        author: detail.author.clone(),
        checkpoint: detail.checkpoint.clone(),
        base_model: detail.base_model.clone(),
        meta: detail.meta.clone(),
        workflow: detail.workflow.as_ref().map(|w| WorkflowInfo {
            saved_file: None,
            ..w.clone()
        }),
        source_key,
        exported_at: chrono::Utc::now().to_rfc3339(),
    };
    let payload_json = serde_json::to_string(&payload).map_err(es)?;

    let mut chunks: Vec<(&str, String)> = vec![("parameters", a1111_parameters(&detail))];
    if let Some((key, raw)) = workflow_chunk {
        chunks.push((key, raw));
    }
    chunks.push(("promptshelf", payload_json));

    let png = inject_png_text(&base_png, &chunks)?;
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(format!("folder not found: {}", parent.display()));
        }
    }
    std::fs::write(&out_path, png).map_err(es)?;

    Ok(ExportCardResult {
        path: out_path.to_string_lossy().into_owned(),
        workflow_expected: detail.workflow.is_some(),
        workflow_embedded,
        workflow_error,
    })
}

#[tauri::command]
pub async fn export_card_png(
    state: tauri::State<'_, crate::AppState>,
    id: String,
    path: String,
) -> Result<ExportCardResult, String> {
    let dir = state.dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        export_card_png_inner(&dir, &id, Path::new(&path))
    })
    .await
    .map_err(es)?
}

/// The save dialog usually adds the filter extension, but a typed name may
/// lack it (or use another one) — the export is always a PNG.
fn normalize_png_path(path: &Path) -> PathBuf {
    let is_png = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("png"));
    if is_png {
        return path.to_path_buf();
    }
    let mut out = path.to_path_buf();
    out.set_extension("png");
    out
}

fn cover_image_path(dir: &Path, card_id: &str) -> Option<PathBuf> {
    let conn = crate::store::open(dir).ok()?;
    let rel: Option<String> = conn
        .query_row(
            "SELECT cv.file FROM cards c
             LEFT JOIN card_images cv ON cv.card_id = c.id
               AND cv.id = COALESCE(c.cover_image_id,
                     (SELECT x.id FROM card_images x WHERE x.card_id = c.id ORDER BY x.sort, x.id LIMIT 1))
             WHERE c.id = ?1",
            params![card_id],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    rel.filter(|p| !p.trim().is_empty()).map(|p| dir.join(p))
}

fn decode_image(path: &Path) -> Option<DynamicImage> {
    let reader = ImageReader::open(path).ok()?.with_guessed_format().ok()?;
    reader.decode().ok()
}

/// Prefer the card's cover; fall back to any other stored image, then to none
/// (the caller draws a paper placeholder).
fn cover_image(dir: &Path, detail: &CardDetail) -> Option<DynamicImage> {
    let mut paths: Vec<PathBuf> = Vec::new();
    if let Some(p) = cover_image_path(dir, &detail.id) {
        paths.push(p);
    }
    for img in &detail.images {
        let p = PathBuf::from(&img.file);
        if !paths.iter().any(|x| x == &p) {
            paths.push(p);
        }
    }
    paths.iter().find_map(|p| decode_image(p))
}

fn encode_png(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, image::ImageFormat::Png)
        .map_err(|e| format!("encode PNG: {e}"))?;
    Ok(out.into_inner())
}

/// A quiet paper-card canvas for cards without images: warm paper, hairline
/// frame and the shelf's Action Blue rule.
fn placeholder_image() -> DynamicImage {
    let (w, h) = (768u32, 1024u32);
    let mut img = image::RgbaImage::from_pixel(w, h, image::Rgba([246, 243, 238, 255]));
    let hairline = image::Rgba([222, 216, 206, 255]);
    let blue = image::Rgba([0, 102, 204, 255]);
    for x in 72..(w - 72) {
        img.put_pixel(x, 72, hairline);
        img.put_pixel(x, h - 73, hairline);
    }
    for y in 72..(h - 72) {
        img.put_pixel(72, y, hairline);
        img.put_pixel(w - 73, y, hairline);
    }
    for y in 136..140 {
        for x in 112..(w - 112) {
            img.put_pixel(x, y, blue);
        }
    }
    DynamicImage::ImageRgba8(img)
}

/// Load the full ComfyUI graph for export. If the card only has the compact
/// summary (graph not downloaded yet), fetch it from CivitAI on demand.
fn load_workflow_graph(dir: &Path, card_id: &str, info: &WorkflowInfo) -> Result<String, String> {
    if let Some(saved) = info.saved_file.as_deref().map(Path::new) {
        if let Ok(text) = std::fs::read_to_string(saved) {
            if is_json_object(&text) {
                return Ok(text);
            }
        }
    }
    let saved = crate::civitai::save_workflow(dir, card_id)?;
    let text = std::fs::read_to_string(&saved).map_err(es)?;
    if !is_json_object(&text) {
        return Err("CIVITAI_NO_WORKFLOW".to_string());
    }
    Ok(text)
}

fn is_json_object(text: &str) -> bool {
    serde_json::from_str::<Value>(text.trim())
        .map(|v| v.is_object())
        .unwrap_or(false)
}

/// ComfyUI API graphs are `{ "<id>": { "class_type": "…", "inputs": {…} } }`.
fn is_api_graph_str(text: &str) -> bool {
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(text.trim()) else {
        return false;
    };
    !obj.is_empty()
        && obj
            .values()
            .all(|v| v.as_object().is_some_and(|n| n.get("class_type").is_some()))
}

// ---------------------------------------------------------------- A1111 text

fn is_lora_kind(kind: &Option<String>) -> bool {
    match kind.as_deref().map(|k| k.trim().to_ascii_lowercase()) {
        None => true,
        Some(k) => k.is_empty() || matches!(k.as_str(), "lora" | "lycoris" | "locon"),
    }
}

fn format_a1111_pair(key: &str, value: &str) -> String {
    let value = value.trim();
    let needs_quote = value.contains(',')
        || value.contains('"')
        || value.contains('\n')
        || value.contains('\r');
    let text = if needs_quote {
        let escaped = value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace(['\n', '\r'], " ");
        format!("\"{escaped}\"")
    } else {
        value.to_string()
    };
    format!("{key}: {text}")
}

/// Build the A1111/Forge `parameters` text for a card. LoRA tags missing from
/// the prompt are appended so A1111 applies the card's lora list; settings come
/// from the "other metadata" rows in their original order.
pub(crate) fn a1111_parameters(detail: &CardDetail) -> String {
    let mut positive = detail.prompt.trim().to_string();
    let lower_positive = positive.to_lowercase();
    for lora in &detail.loras {
        if !is_lora_kind(&lora.kind) {
            continue;
        }
        let name = lora.name.trim();
        if name.is_empty() {
            continue;
        }
        let lower_name = name.to_lowercase();
        let already = lower_positive.contains(&format!("<lora:{lower_name}:"))
            || lower_positive.contains(&format!("<lora:{lower_name}>"))
            || lower_positive.contains(&format!("<lyco:{lower_name}:"));
        if already {
            continue;
        }
        let weight = if lora.value.trim().is_empty() {
            "1"
        } else {
            lora.value.trim()
        };
        if !positive.is_empty() && !positive.ends_with('\n') {
            positive.push('\n');
        }
        positive.push_str(&format!("<lora:{name}:{weight}>"));
    }

    let mut out = positive;
    let negative = detail.negative_prompt.trim();
    if !negative.is_empty() {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str("Negative prompt: ");
        out.push_str(negative);
    }

    // Standard A1111 settings order; generators and our own reader expect the
    // settings line to start with `Steps:` when that row is present.
    const ORDER: [&str; 12] = [
        "Steps",
        "Sampler",
        "Schedule type",
        "CFG scale",
        "Seed",
        "Size",
        "Model hash",
        "VAE",
        "Clip skip",
        "Denoising strength",
        "Version",
        "Base model",
    ];
    let mut known_values: Vec<(&'static str, String)> = Vec::new();
    let mut used: HashSet<usize> = HashSet::new();
    for (i, meta) in detail.meta.iter().enumerate() {
        let Some(label) = (match meta.k.trim().to_ascii_lowercase().as_str() {
            "seed" => Some("Seed"),
            "steps" => Some("Steps"),
            "sampler" => Some("Sampler"),
            "scheduler" | "schedule type" => Some("Schedule type"),
            "cfg" | "cfg scale" | "guidance" => Some("CFG scale"),
            "size" => Some("Size"),
            "model hash" => Some("Model hash"),
            "vae" => Some("VAE"),
            "clip skip" => Some("Clip skip"),
            "denoise" | "denoising strength" => Some("Denoising strength"),
            "version" => Some("Version"),
            "base model" | "basemodel" | "base_model" => Some("Base model"),
            // Handled from the dedicated card fields below.
            "model" | "checkpoint" => None,
            _ => None,
        }) else {
            continue;
        };
        used.insert(i);
        let value = meta.v.trim();
        if !value.is_empty() && !known_values.iter().any(|(k, _)| *k == label) {
            known_values.push((label, value.to_string()));
        }
    }
    let mut pairs: Vec<(String, String)> = ORDER
        .iter()
        .filter_map(|label| {
            known_values
                .iter()
                .find(|(k, _)| k == label)
                .map(|(k, v)| (k.to_string(), v.clone()))
        })
        .collect();
    if let Some(cp) = detail
        .checkpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        pairs.push(("Model".to_string(), cp.to_string()));
    }
    if !detail.base_model.trim().is_empty()
        && !pairs.iter().any(|(k, _)| k.eq_ignore_ascii_case("Base model"))
    {
        pairs.push(("Base model".to_string(), detail.base_model.trim().to_string()));
    }
    for (i, meta) in detail.meta.iter().enumerate() {
        if used.contains(&i) {
            continue;
        }
        let key = meta.k.trim();
        let value = meta.v.trim();
        if key.is_empty() || value.is_empty() {
            continue;
        }
        // A1111 settings are "Key: value" pairs separated by commas; keys with
        // separator characters cannot round-trip through that grammar.
        if key.contains([':', ',', '\n', '\r']) {
            continue;
        }
        pairs.push((key.to_string(), value.to_string()));
    }

    if !pairs.is_empty() {
        if !out.is_empty() {
            out.push('\n');
        }
        let settings = pairs
            .iter()
            .map(|(k, v)| format_a1111_pair(k, v))
            .collect::<Vec<_>>()
            .join(", ");
        out.push_str(&settings);
    }
    out
}

// ---------------------------------------------------------------- PNG writer

/// PNG tEXt carries Latin-1 only; ASCII text uses it for maximum generator
/// compatibility, anything else (Cyrillic prompts, notes…) goes into iTXt as
/// UTF-8. Both are read back by `image_meta::parse_png`.
fn text_chunk(keyword: &str, text: &str) -> Result<Vec<u8>, String> {
    if keyword.is_empty() || keyword.len() > 79 || !keyword.is_ascii() {
        return Err(format!("bad PNG text keyword: {keyword}"));
    }
    let mut data = Vec::with_capacity(keyword.len() + 5 + text.len());
    data.extend_from_slice(keyword.as_bytes());
    data.push(0);
    if text.is_ascii() {
        data.extend_from_slice(text.as_bytes());
        png_chunk(b"tEXt", &data)
    } else {
        // keyword\0 comp_flag=0 comp_method=0 lang\0 translated\0 text
        data.extend_from_slice(&[0, 0, 0, 0]);
        data.extend_from_slice(text.as_bytes());
        png_chunk(b"iTXt", &data)
    }
}

fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Result<Vec<u8>, String> {
    let len = u32::try_from(data.len()).map_err(|_| "PNG chunk too large".to_string())?;
    let crc = crc32_parts(&[kind.as_slice(), data]);
    let mut out = Vec::with_capacity(12 + data.len());
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    out.extend_from_slice(&crc.to_be_bytes());
    Ok(out)
}

fn crc32_parts(parts: &[&[u8]]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for part in parts {
        for &byte in *part {
            crc ^= byte as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
    }
    !crc
}

/// Insert text chunks before the first `IDAT` (valid and readable by tools
/// that stop scanning at pixel data) — or before `IEND` if there is no IDAT.
fn inject_png_text(base: &[u8], entries: &[(&str, String)]) -> Result<Vec<u8>, String> {
    if !base.starts_with(&PNG_SIGNATURE) {
        return Err("not a PNG".to_string());
    }
    let mut pos = PNG_SIGNATURE.len();
    let mut insert_at: Option<usize> = None;
    while pos + 8 <= base.len() {
        let len = u32::from_be_bytes([base[pos], base[pos + 1], base[pos + 2], base[pos + 3]]) as usize;
        let kind = &base[pos + 4..pos + 8];
        let end = pos
            .checked_add(12)
            .and_then(|n| n.checked_add(len))
            .ok_or_else(|| "corrupt PNG".to_string())?;
        if end > base.len() {
            return Err("truncated PNG".to_string());
        }
        if kind == b"IDAT" || kind == b"IEND" {
            insert_at = Some(pos);
            break;
        }
        pos = end;
    }
    let at = insert_at.unwrap_or(base.len());
    let mut chunks: Vec<Vec<u8>> = Vec::with_capacity(entries.len());
    let mut extra = 0usize;
    for (key, value) in entries {
        let chunk = text_chunk(key, value)?;
        extra += chunk.len();
        chunks.push(chunk);
    }
    let mut out = Vec::with_capacity(base.len() + extra);
    out.extend_from_slice(&base[..at]);
    for chunk in chunks {
        out.extend_from_slice(&chunk);
    }
    out.extend_from_slice(&base[at..]);
    Ok(out)
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Lora, MetaItem, NewCardInput};
    use image::GenericImageView;

    fn tmp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("promptshelf-file-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(d.join("images")).unwrap();
        std::fs::create_dir_all(d.join("images").join("originals")).unwrap();
        d
    }

    fn make_png(path: &Path, w: u32, h: u32) {
        let img = image::DynamicImage::ImageRgb8(image::RgbImage::from_fn(w, h, |x, y| {
            image::Rgb([(x % 256) as u8, (y % 256) as u8, ((x + y) % 256) as u8])
        }));
        img.save_with_format(path, image::ImageFormat::Png).unwrap();
    }

    fn base_input(prompt: &str, images: Vec<String>) -> NewCardInput {
        NewCardInput {
            prompt: prompt.to_string(),
            variants: vec![],
            negative_prompt: String::new(),
            note: String::new(),
            rating: 0,
            tags: vec![],
            images,
            loras: vec![],
            group_id: None,
            author: None,
            checkpoint: None,
            base_model: None,
            meta: vec![],
            workflow: None,
            source_key: None,
            allow_empty_prompt: false,
        }
    }

    fn sample_workflow_info(title: &str) -> WorkflowInfo {
        WorkflowInfo {
            engine: "ComfyUI".to_string(),
            node_count: 3,
            link_count: 1,
            group_count: 0,
            node_types: vec![crate::models::WorkflowNode {
                name: "KSampler".to_string(),
                count: 1,
            }],
            image_id: "42".to_string(),
            title: title.to_string(),
            saved_file: None,
        }
    }

    #[test]
    fn export_roundtrip_without_workflow_restores_full_card() {
        let dir = tmp_dir("roundtrip");
        let src = dir.join("src.png");
        make_png(&src, 320, 240);
        let mut input = base_input("мастерпис, 1girl, <lora:add_detail:0.7>", vec![src.to_string_lossy().into_owned()]);
        input.variants = vec!["second variant".to_string()];
        input.negative_prompt = "lowres, bad hands".to_string();
        input.note = "keep this note".to_string();
        input.rating = 4;
        input.tags = vec!["portrait".to_string(), "film".to_string()];
        input.author = Some("author".to_string());
        input.checkpoint = Some("dreamshaper_8".to_string());
        input.base_model = Some("SDXL 1.0".to_string());
        input.loras = vec![
            Lora {
                name: "add_detail".to_string(),
                value: "0.7".to_string(),
                url: Some("https://civitai.com/models/1".to_string()),
                kind: None,
            },
            Lora {
                name: "extra_lora".to_string(),
                value: "0.4".to_string(),
                url: None,
                kind: None,
            },
        ];
        input.meta = vec![
            MetaItem { k: "Steps".into(), v: "30".into() },
            MetaItem { k: "Sampler".into(), v: "DPM++ 2M Karras".into() },
            MetaItem { k: "Scheduler".into(), v: "Karras".into() },
            MetaItem { k: "CFG".into(), v: "7".into() },
            MetaItem { k: "Seed".into(), v: "12345".into() },
            MetaItem { k: "Size".into(), v: "512x768".into() },
            MetaItem { k: "VAE".into(), v: "vae-ft-mse".into() },
            MetaItem { k: "ADetailer prompt".into(), v: "a cat, dog: thing".into() },
        ];
        let detail = crate::cards::create_card_inner(&dir, input).unwrap();

        let out = dir.join("export.png");
        let res = export_card_png_inner(&dir, &detail.id, &out).unwrap();
        assert!(res.workflow_expected == false);
        assert!(res.workflow_embedded == false);
        assert_eq!(res.path, out.to_string_lossy());

        // A1111 parameters chunk is readable by generators and carries the
        // prompt, negative, appended lora tags and settings.
        let bytes = std::fs::read(&out).unwrap();
        let raw = crate::image_meta::read_workflow_graph_file(&out);
        assert!(raw.is_none());
        let meta = crate::image_meta::parse_image_metadata(&bytes).expect("promptshelf metadata");
        assert_eq!(meta.engine, "PromptShelf");
        let card = meta.promptshelf.expect("payload");
        assert_eq!(card.prompt, detail.prompt);
        assert_eq!(card.variants, vec!["second variant"]);
        assert_eq!(card.negative_prompt, "lowres, bad hands");
        assert_eq!(card.note, "keep this note");
        assert_eq!(card.rating, 4);
        assert_eq!(card.tags, vec!["film", "portrait"]);
        assert_eq!(card.author.as_deref(), Some("author"));
        assert_eq!(card.checkpoint.as_deref(), Some("dreamshaper_8"));
        assert_eq!(card.base_model, "SDXL 1.0");
        assert_eq!(card.loras.len(), 2);
        assert_eq!(card.meta.len(), 8);
        assert!(card.workflow.is_none());
        assert_eq!(card.source_key, None);

        // Drop the private payload and parse the A1111 chunk on its own.
        let a1111_text = a1111_parameters(&crate::cards::get_card_inner(&dir, &detail.id).unwrap());
        assert!(a1111_text.contains("Negative prompt: lowres, bad hands"));
        assert!(a1111_text.contains("<lora:extra_lora:0.4>"));
        assert!(a1111_text.contains("ADetailer prompt: \"a cat, dog: thing\""));
        assert!(a1111_text.contains("Model: dreamshaper_8"));
        assert!(a1111_text.contains("Base model: SDXL 1.0"));
        let parsed = crate::image_meta::parse_image_metadata(
            &png_with_only_parameters(&a1111_text),
        )
        .expect("A1111 parse");
        assert_eq!(parsed.engine, "A1111");
        assert_eq!(parsed.negative_prompt, "lowres, bad hands");
        assert_eq!(parsed.checkpoint, "dreamshaper_8");
        assert_eq!(parsed.base_model, "SDXL 1.0");
        let get = |k: &str| parsed.meta.iter().find(|x| x.k == k).map(|x| x.v.as_str());
        assert_eq!(get("Steps"), Some("30"));
        assert_eq!(get("Scheduler"), Some("Karras"));
        assert_eq!(get("CFG"), Some("7"));
        assert_eq!(get("Seed"), Some("12345"));
        assert_eq!(get("Size"), Some("512x768"));
        assert_eq!(get("VAE"), Some("vae-ft-mse"));
        assert_eq!(get("Adetailer Prompt"), Some("a cat, dog: thing"));
        assert!(parsed.loras.iter().any(|l| l.name == "extra_lora" && l.value == "0.4"));
        std::fs::remove_dir_all(&dir).ok();
    }

    fn png_with_only_parameters(text: &str) -> Vec<u8> {
        let mut png = Vec::new();
        let img = DynamicImage::ImageRgb8(image::RgbImage::new(4, 4));
        img.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        inject_png_text(&png, &[("parameters", text.to_string())]).unwrap()
    }

    #[test]
    fn exports_placeholder_when_card_has_no_images() {
        let dir = tmp_dir("placeholder");
        let detail = crate::cards::create_card_inner(
            &dir,
            base_input("prompt only", vec![]),
        )
        .unwrap();
        let out = dir.join("noext");
        let res = export_card_png_inner(&dir, &detail.id, &out).unwrap();
        let expected = dir.join("noext.png");
        assert_eq!(res.path, expected.to_string_lossy());
        let bytes = std::fs::read(&expected).unwrap();
        let img = image::load_from_memory(&bytes).unwrap();
        assert_eq!(img.dimensions(), (768, 1024));
        let meta = crate::image_meta::parse_image_metadata(&bytes).unwrap();
        assert_eq!(meta.engine, "PromptShelf");
        assert_eq!(meta.promptshelf.unwrap().prompt, "prompt only");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn embeds_ui_workflow_and_api_workflow_chunks() {
        let dir = tmp_dir("workflow");
        let ui_graph = r#"{"nodes":[{"id":1,"type":"KSampler"}],"links":[]}"#;
        let api_graph = r#"{"1":{"class_type":"KSampler","inputs":{"steps":20}}}"#;
        let ui_path = dir.join("ui.json");
        let api_path = dir.join("api.json");
        std::fs::write(&ui_path, ui_graph).unwrap();
        std::fs::write(&api_path, api_graph).unwrap();

        for (kind, path, graph) in [("ui", &ui_path, ui_graph), ("api", &api_path, api_graph)] {
            let mut input = base_input(&format!("{kind} card"), vec![]);
            let mut info = sample_workflow_info(&format!("title-{kind}"));
            info.saved_file = Some(path.to_string_lossy().into_owned());
            input.workflow = Some(info);
            let detail = crate::cards::create_card_inner(&dir, input).unwrap();
            let out = dir.join(format!("{kind}.png"));
            let res = export_card_png_inner(&dir, &detail.id, &out).unwrap();
            assert!(res.workflow_expected);
            assert!(res.workflow_embedded, "{kind}: {:?}", res.workflow_error);

            let bytes = std::fs::read(&out).unwrap();
            let meta = crate::image_meta::parse_image_metadata(&bytes).unwrap();
            assert_eq!(meta.engine, "PromptShelf");
            let card = meta.promptshelf.unwrap();
            assert!(card.workflow.is_some());
            assert!(card.workflow.as_ref().unwrap().saved_file.is_none());
            let graph_meta = meta.workflow_graph.expect("graph");
            let parsed: Value = serde_json::from_str(&graph_meta).unwrap();
            let expected: Value = serde_json::from_str(graph).unwrap();
            assert_eq!(parsed, expected);

            // The raw chunk lands under the right ComfyUI keyword.
            let raw_bytes = crate::image_meta::extract_raw(&bytes);
            if kind == "ui" {
                assert!(raw_bytes.text.contains_key("workflow"));
            } else {
                assert!(raw_bytes.text.contains_key("prompt"));
            }
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn restored_card_creates_workflow_file_from_staged_png() {
        let dir = tmp_dir("restore-workflow");
        let graph = r#"{"nodes":[{"id":1,"type":"KSampler"}],"links":[]}"#;
        let graph_path = dir.join("graph.json");
        std::fs::write(&graph_path, graph).unwrap();
        let mut input = base_input("source card", vec![]);
        let mut info = sample_workflow_info("restored-flow");
        info.saved_file = Some(graph_path.to_string_lossy().into_owned());
        input.workflow = Some(info);
        let source = crate::cards::create_card_inner(&dir, input).unwrap();
        let exported = dir.join("card.png");
        export_card_png_inner(&dir, &source.id, &exported).unwrap();

        // Simulate the drop pipeline: staged temp copy of the PNG + metadata.
        let bytes = std::fs::read(&exported).unwrap();
        let meta = crate::image_meta::parse_image_metadata(&bytes).unwrap();
        let payload = meta.promptshelf.unwrap();
        let staged = dir.join("staged.png");
        std::fs::copy(&exported, &staged).unwrap();
        let mut restored = base_input(&payload.prompt, vec![staged.to_string_lossy().into_owned()]);
        restored.tags = payload.tags;
        restored.note = payload.note;
        restored.rating = payload.rating;
        restored.variants = payload.variants;
        restored.loras = payload.loras;
        restored.meta = payload.meta;
        restored.workflow = payload.workflow;
        let detail = crate::cards::create_card_inner(&dir, restored).unwrap();
        let wf = detail.workflow.expect("workflow summary");
        let saved = wf.saved_file.expect("workflow file path");
        assert!(Path::new(&saved).exists());
        let saved_json: Value = serde_json::from_str(&std::fs::read_to_string(&saved).unwrap()).unwrap();
        let expected: Value = serde_json::from_str(graph).unwrap();
        assert_eq!(saved_json, expected);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parses_text_chunks_after_idat() {
        let mut png = Vec::new();
        let img = DynamicImage::ImageRgb8(image::RgbImage::new(4, 4));
        img.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        let mut extra = text_chunk("parameters", "after idat\nSteps: 10, Sampler: Euler").unwrap();
        extra.extend(text_chunk("workflow", r#"{"nodes":[]}"#).unwrap());
        let iend = png.len() - 12;
        let mut with_tail = Vec::new();
        with_tail.extend_from_slice(&png[..iend]);
        with_tail.extend_from_slice(&extra);
        with_tail.extend_from_slice(&png[iend..]);
        let meta = crate::image_meta::parse_image_metadata(&with_tail).expect("metadata");
        assert_eq!(meta.prompt, "after idat");
    }

    #[test]
    fn unicode_prompt_uses_itxt_and_roundtrips() {
        let dir = tmp_dir("unicode");
        let detail = crate::cards::create_card_inner(
            &dir,
            base_input("девушка в саду, мягкий свет", vec![]),
        )
        .unwrap();
        let out = dir.join("unicode.png");
        export_card_png_inner(&dir, &detail.id, &out).unwrap();
        let bytes = std::fs::read(&out).unwrap();
        let raw = crate::image_meta::extract_raw(&bytes);
        assert!(raw.text.get("parameters").unwrap().contains("девушка"));
        let meta = crate::image_meta::parse_image_metadata(&bytes).unwrap();
        assert_eq!(meta.prompt, "девушка в саду, мягкий свет");
        // Verify the iTXt-specific path by checking the chunk keyword.
        let chunks = raw_text_chunk_kinds(&bytes);
        assert!(chunks.iter().any(|(k, kind)| k == "parameters" && kind == "iTXt"));
        assert!(a1111_parameters(&crate::cards::get_card_inner(&dir, &detail.id).unwrap()).contains("девушка"));
        std::fs::remove_dir_all(&dir).ok();
    }

    fn raw_text_chunk_kinds(bytes: &[u8]) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let mut pos = 8;
        while pos + 12 <= bytes.len() {
            let len = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]) as usize;
            let kind = &bytes[pos + 4..pos + 8];
            let data = &bytes[pos + 8..pos + 8 + len];
            if kind == b"tEXt" || kind == b"iTXt" || kind == b"zTXt" {
                if let Some(z) = data.iter().position(|b| *b == 0) {
                    out.push((
                        String::from_utf8_lossy(&data[..z]).into_owned(),
                        String::from_utf8_lossy(kind).into_owned(),
                    ));
                }
            }
            pos += 12 + len;
        }
        out
    }
}
