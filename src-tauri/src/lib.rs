mod account;
mod browse;
mod card_file;
mod cards;
mod civitai;
mod comfyui;
mod dedup;
mod downloads;
mod group_style;
mod image_meta;
mod images;
mod lora_scan;
mod lora_updates;
mod loras;
mod models;
mod store;
mod transfer;
mod translate;
mod util;

#[cfg(test)]
mod tests_cards;
#[cfg(test)]
mod tests_dedup;
#[cfg(test)]
mod tests_images;
#[cfg(test)]
mod tests_util;

use std::path::PathBuf;
use tauri::Manager;

/// Shared application state: the active library dir and the default one
/// (where the location manifest lives).
pub struct AppState {
    pub dir: PathBuf,
    pub default_dir: PathBuf,
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            let default_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
            std::fs::create_dir_all(&default_dir).map_err(|e| e.to_string())?;
            // A custom library location, if recorded, wins over the default.
            let dir = util::read_manifest_dir(&default_dir).unwrap_or_else(|| default_dir.clone());
            std::fs::create_dir_all(dir.join("images")).map_err(|e| e.to_string())?;
            std::fs::create_dir_all(dir.join("images").join("originals")).map_err(|e| e.to_string())?;
            {
                let conn = store::open(&dir)?;
                store::init_schema(&conn)?;
            }
            app.manage(AppState { dir, default_dir });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            card_file::export_card_png,
            cards::list_cards,
            cards::get_card,
            cards::create_card,
            cards::update_card,
            cards::delete_card,
            cards::add_card_image,
            cards::delete_card_image,
            cards::set_cover,
            cards::set_card_pinned,
            cards::list_tags,
            cards::list_card_models,
            cards::list_groups,
            cards::create_group,
            cards::set_group_style,
            cards::reorder_groups,
            cards::rename_group,
            cards::delete_group,
            cards::move_cards,
            images::import_dropped_file,
            image_meta::read_image_metadata,
            civitai::civitai_import,
            civitai::backfill_card_base_models,
            civitai::civitai_source_key,
            civitai::civitai_download,
            civitai::civitai_workflow_save,
            comfyui::comfyui_open_workflow,
            loras::list_loras,
            loras::lora_shelf_index,
            loras::get_lora,
            loras::delete_lora_file,
            loras::create_lora,
            loras::update_lora,
            loras::delete_lora,
            loras::add_lora_image,
            loras::delete_lora_image,
            loras::set_lora_cover,
            loras::set_lora_pinned,
            loras::list_lora_tags,
            loras::list_lora_models,
            loras::list_lora_groups,
            loras::create_lora_group,
            loras::set_lora_group_style,
            loras::reorder_lora_groups,
            loras::rename_lora_group,
            loras::delete_lora_group,
            loras::move_loras,
            loras::check_lora_duplicates,
            civitai::civitai_lora_import,
            civitai::civitai_lora_source_key,
            browse::civitai_browse_images,
            browse::civitai_browse_image,
            browse::civitai_browse_models,
            browse::civitai_browse_model,
            browse::civitai_browse_enums,
            browse::civitai_browse_tags,
            browse::civitai_browse_image_tags,
            browse::civitai_browse_user,
            downloads::civitai_download_start,
            downloads::civitai_downloads_list,
            downloads::civitai_download_pause,
            downloads::civitai_download_resume,
            downloads::civitai_download_cancel,
            downloads::civitai_download_clear,
            downloads::civitai_downloads_clear_history,
            downloads::civitai_list_model_subdirs,
            lora_scan::lora_scan_start,
            lora_scan::lora_scan_state,
            lora_scan::lora_scan_cancel,
            lora_scan::lora_scan_import,
            lora_scan::lora_scan_import_cancel,
            lora_scan::lora_scan_import_state,
            lora_updates::lora_updates_check,
            lora_updates::lora_updates_state,
            lora_updates::lora_updates_cancel,
            account::civitai_account,
            account::civitai_set_local_avatar,
            account::civitai_clear_local_avatar,
            account::civitai_claim_daily_boost,
            account::civitai_toggle_reaction,
            account::civitai_auto_react,
            account::civitai_auto_react_status,
            dedup::check_duplicates,
            store::get_settings,
            store::set_settings,
            images::paste_image_from_clipboard,
            images::save_temp_image,
            images::preview_image,
            images::discard_temp,
            transfer::export_library,
            transfer::import_library,
            util::get_library_paths,
            util::inspect_library_dir,
            util::move_library,
            util::reveal_file,
            util::open_url,
            util::copy_text,
            util::paste_text_from_clipboard,
            translate::translate_prompt
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
